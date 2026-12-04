// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { PluginCommonModule, ProcessContext, Type, VendurePlugin } from '@vendure/core';
import {
    fingerprintPublicKey,
    Heartbeat,
    LicenceStatus,
    RevocationChecker,
    UpdateChecker,
    verifyLicence,
    warnIfIncompatibleVendure, EvaluationClient, EvaluationState } from '@huloglobal/vendure-licence-sdk';

import { FraudPreventionService } from './fraud-prevention.service';
import { FraudPreventionController } from './fraud-prevention.controller';
import { FraudOrderGuard } from './order-guard';
import { FraudCrons } from './crons';
import { FraudPreventionPluginOptions } from './types';
import { fraudPreChargeProcess } from './order-process';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PKG_VERSION: string = require('../package.json').version;
const PKG_NAME = '@huloglobal/vendure-plugin-fraud-prevention';
const PLUGIN_ID = 'vendure-plugin-fraud-prevention';

const HULO_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoLmNM5UljRqe71drM6lR
Ba5vXrLOcV3GAHkYvnVFQSqdE0avrge/jsD7WdA6x8qQFNRugxQcxDJa2l0+C+BH
SbU9TimGwhA1yusHHfuz9LAXks5IQ48+2e6Pulh7iThXPJUnIKqKZUN5HhL79aaK
vrZKIgSfVhwE5PMPXWZ+Ij5IRf74PLIUn1Er75qhBXlDJ4vF8y8/3owURNC1XiUB
DGElwV/LYNoqAQei4oixe4EAxPGvFi11pgHiGuRxuWckA88y6ZHLt6urfAY9sCkj
kF+2dc2yS3j7lD+SYAaV5LQYYjePP1CYvxCZ7HHRKqthHopxY1hsK2tBtni3f7/c
UwIDAQAB
-----END PUBLIC KEY-----`;

const REVOCATION_URL = process.env.HULO_LICENCE_REVOCATION_URL
    || 'https://elite.charity/licence/revoked.json';

export interface FraudPluginInitOptions extends FraudPreventionPluginOptions {
    /** JWT licence key from huloglobal.com. Without a valid licence (or
     *  the 14-day evaluation) the plugin runs in the FREE tier: scoring,
     *  monitor and hold mode (block-level orders refused before the
     *  charge), manual lists, custom weights, simulate, lookup. Enforce
     *  mode (review queue), threat feeds, e-mail/chat alerts, the HTTP
     *  fulfilment gate and the weekly report need premium. */
    licenceKey?: string;
}

let cachedOptions: FraudPluginInitOptions = {};
export function getOptions(): FraudPluginInitOptions { return cachedOptions; }

/**
 * `@huloglobal/vendure-plugin-fraud-prevention`
 *
 * Signal-based order risk scoring with real enforcement. Every placed
 * order is assessed server-side (velocity, disposable emails,
 * block/allow lists incl. CIDR feeds, high-risk countries, failed
 * payments, plus-addressing abuse); per-channel thresholds decide
 * allow / review / block, and a manual review queue with an
 * approve/reject workflow holds licence fulfilment until a human
 * decides. Threat feeds (FireHOL, Spamhaus DROP, Tor exits,
 * disposable-email domains) sync daily.
 */
@VendurePlugin({
    imports: [PluginCommonModule],
    controllers: [FraudPreventionController],
    providers: [FraudPreventionService, FraudOrderGuard, FraudCrons],
    // Hold mode's pre-charge check: runs on the move to ArrangingPayment, fails open.
    configuration: config => {
        const process = config.orderOptions.process || [];
        if (!process.includes(fraudPreChargeProcess as any)) config.orderOptions.process = [...process, fraudPreChargeProcess as any];
        return config;
    },
    compatibility: '^3.0.0',
})
export class FraudPreventionPlugin {
    private static evalClientInternal: EvaluationClient | null = null;
    static getEvalState(): EvaluationState | null { return FraudPreventionPlugin.evalClientInternal?.getState() ?? null; }
    static getEvalInstanceId(): string | null { return FraudPreventionPlugin.evalClientInternal?.getInstanceId() ?? null; }
    /** Licensed installs AND installs inside the 14-day server-anchored
     *  evaluation window get the full feature set. After the window the
     *  plugin drops to the free tier. */
    static hasPremiumAccess(): boolean {
        if (FraudPreventionPlugin.licenceStatus?.valid) return true;
        return !!FraudPreventionPlugin.evalClientInternal?.getState()?.active;
    }

    private static licenceHost = '';

    /** Verify + apply a licence key at runtime (admin-UI activation).
     *  Identical checks to boot-time verification: signature, pluginId,
     *  domain binding, expiry, revocation list. Only applied when valid. */
    static activateRuntimeLicence(key: string): LicenceStatus {
        const status = verifyLicence({
            licenceKey: key, pluginId: PLUGIN_ID, host: FraudPreventionPlugin.licenceHost,
            publicKey: HULO_PUBLIC_KEY, revokedIds: FraudPreventionPlugin.revocation?.getRevokedIds(),
        });
        if (status.valid) {
            FraudPreventionPlugin.licenceStatus = status;
            FraudPreventionPlugin.activeLicenceKey = key;
            FraudPreventionPlugin.evalClientInternal?.stop();
        }
        return status;
    }

    /** The key currently in force (env/init key, admin-activated key or the one the
     *  purchase claim installed) — the heartbeat reads it on every ping so usage
     *  stats stay attributed to the licence after a runtime activation. */
    private static activeLicenceKey: string | null = null;

    /** Drop an admin-activated key at runtime: back to unlicensed state
     *  (an env/init key, if any, is re-verified by the caller flow) and
     *  the evaluation clock resumes from wherever the server says it is. */
    static deactivateRuntimeLicence(): void {
        FraudPreventionPlugin.activeLicenceKey = null;
        FraudPreventionPlugin.licenceStatus = {
            valid: false,
            message: 'No licence key configured. The plugin will run in unlicensed (degraded) mode.',
        } as LicenceStatus;
        if (FraudPreventionPlugin.evalClientInternal) {
            FraudPreventionPlugin.evalClientInternal.start();
        } else {
            FraudPreventionPlugin.evalClientInternal = new EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION, site: () => FraudPreventionPlugin.licenceHost || null });
            if (FraudPreventionPlugin.statsProvider) FraudPreventionPlugin.evalClientInternal.setStatsProvider(FraudPreventionPlugin.statsProvider);
            FraudPreventionPlugin.evalClientInternal.start();
        }
    }
    static startEvaluation(): void {
        if (!FraudPreventionPlugin.evalClientInternal) {
            FraudPreventionPlugin.evalClientInternal = new EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION, site: () => FraudPreventionPlugin.licenceHost || null });
            FraudPreventionPlugin.evalClientInternal.start();
        }
    }

    /** Usage-stats provider shared by the evaluation client and the heartbeat, kept so
     *  an evaluation client created later (key deactivated at runtime) gets it too. */
    private static statsProvider: (() => Promise<Record<string, number>>) | null = null;

    constructor(private service: FraudPreventionService, private processContext: ProcessContext) {
        // Anonymous 30-day aggregates (numbers only) for the evaluation reminder emails
        // and, after purchase, the daily heartbeat — so renewal and win-back emails can
        // say what the plugin did for the store.
        // The init() options reach the service here (avsResolver, smtp, cancel/refund on reject, …).
        service.setOptions(cachedOptions);
        FraudPreventionPlugin.statsProvider = () => service.evalStats();
        FraudPreventionPlugin.evalClientInternal?.setStatsProvider(FraudPreventionPlugin.statsProvider);
        FraudPreventionPlugin.heartbeat?.setStatsProvider(FraudPreventionPlugin.statsProvider);
        // Weekly "what Fraud Prevention did for you" report — tier/licence come from here.
        service.initDigest({
            licenceStatus: () => FraudPreventionPlugin.getLicenceStatus(),
            evalState: () => FraudPreventionPlugin.getEvalState(),
        });
    }

    /** Apply an admin-activated licence key persisted in the DB. Runs
     *  after DI is up; an explicitly configured env/init key wins. The
     *  weekly report scheduler starts here, on the worker only. */
    async onApplicationBootstrap() {
        if (this.processContext.isWorker) this.service.startDigest();
        if (FraudPreventionPlugin.isLicensed()) return;
        const stored = await this.service.loadStoredLicenceKey();
        if (stored) {
            const st = FraudPreventionPlugin.activateRuntimeLicence(stored);
            // eslint-disable-next-line no-console
            if (st.valid) console.log(`[${PKG_NAME}] licence restored from admin activation — ${st.message}`);
        }
    }

    private static revocation: RevocationChecker | null = null;
    private static updateChecker: UpdateChecker | null = null;
    private static heartbeat: Heartbeat | null = null;
    private static licenceStatus: LicenceStatus | null = null;

    static getUpdateChecker(): UpdateChecker | null { return FraudPreventionPlugin.updateChecker; }
    static getPackageVersion(): string { return PKG_VERSION; }
    static getPackageName(): string { return PKG_NAME; }
    /** Read by controller + service to gate premium features. */
    static getLicenceStatus(): LicenceStatus | null { return FraudPreventionPlugin.licenceStatus; }
    static isLicensed(): boolean { return !!FraudPreventionPlugin.licenceStatus?.valid; }

    static init(options: FraudPluginInitOptions = {}): Type<FraudPreventionPlugin> {
        cachedOptions = options;

        warnIfIncompatibleVendure({
            pluginPackageName: PKG_NAME,
            pluginPackageVersion: PKG_VERSION,
            supportedRange: { min: '3.5.0', max: '4.0.0' },
        });

        if (!FraudPreventionPlugin.revocation) {
            FraudPreventionPlugin.revocation = new RevocationChecker(REVOCATION_URL);
            FraudPreventionPlugin.revocation.start();
        }
        if (!FraudPreventionPlugin.updateChecker) {
            FraudPreventionPlugin.updateChecker = new UpdateChecker(PKG_NAME, PKG_VERSION);
            FraudPreventionPlugin.updateChecker.start();
        }

        const host = (options.publicBaseUrl || '')
            .replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        FraudPreventionPlugin.licenceHost = host;
        const status = verifyLicence({
            licenceKey: options.licenceKey,
            pluginId: PLUGIN_ID,
            host,
            publicKey: HULO_PUBLIC_KEY,
            revokedIds: FraudPreventionPlugin.revocation.getRevokedIds(),
        });
        FraudPreventionPlugin.licenceStatus = status;
        FraudPreventionPlugin.activeLicenceKey = status.valid ? (options.licenceKey || null) : null;

        if (!status.valid) {
            // Unlicensed: register the install (no premium is granted by this; the 14-day
            // evaluation; premium paths stay on until it expires.
            FraudPreventionPlugin.startEvaluation();
            // eslint-disable-next-line no-console
            console.warn(
                `[${PKG_NAME}] ${status.message}` +
                ` — Running in FREE tier: scoring, monitor and hold mode, manual lists, weights and simulate.` +
                ` Enforce mode (review queue), threat-feed sync, e-mail/chat alerts and the weekly report` +
                ` require a licence: https://huloglobal.com/vendure-plugins/fraud-prevention/`,
            );
        }

        if (!FraudPreventionPlugin.heartbeat) {
            FraudPreventionPlugin.heartbeat = new Heartbeat({
                packageName: PKG_NAME,
                packageVersion: PKG_VERSION,
                licenceKey: options.licenceKey,
                licenceKeyProvider: () => FraudPreventionPlugin.activeLicenceKey,
                publicKeyFingerprint: fingerprintPublicKey(HULO_PUBLIC_KEY),
            });
            FraudPreventionPlugin.heartbeat.start();
        }

        return FraudPreventionPlugin;
    }

    static uiExtensions = {
        extensionPath: __dirname + '/../ui',
        ngModules: [
            {
                type: 'lazy' as const,
                route: 'fraud-prevention',
                ngModuleFileName: 'fraud-prevention.module.ts',
                ngModuleName: 'FraudPreventionModule',
            },
            {
                type: 'shared' as const,
                ngModuleFileName: 'order-fraud-shared.module.ts',
                ngModuleName: 'OrderFraudSharedModule',
            },
            {
                type: 'shared' as const,
                ngModuleFileName: 'fraud-prevention-nav.module.ts',
                ngModuleName: 'FraudPreventionNavModule',
            },
        ],
    };
}
