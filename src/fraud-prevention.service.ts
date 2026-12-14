// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import {
    LicenceStore, adapterFor, PurchaseClaimClient, PluginPrefs, WeeklyDigest, composeDigest, formatStat,
    smtpTransportFromEnv, describeLicence, licenceLifecycleNotice, hostedRequest,
    DigestMail, DigestStat, DigestTip, EvaluationState, LicenceStatus, WeeklyDigestSettings,
} from '@huloglobal/vendure-licence-sdk';
import { createHash } from 'crypto';
import { Injectable, OnModuleInit } from '@nestjs/common';
import {
    EventBus,
    ID,
    Logger,
    Order,
    OrderService,
    Payment,
    PaymentMethod,
    RequestContext,
    RequestContextService,
    TransactionalConnection,
} from '@vendure/core';
import * as nodemailer from 'nodemailer';
import * as https from 'https';
import * as http from 'http';

import {
    DEFAULT_CONFIG,
    DEFAULT_WEIGHTS,
    FRAUD_MODES,
    FraudAssessment,
    FraudChannelConfig,
    FraudMode,
    FraudPreventionPluginOptions,
    FraudSignal,
    RiskLevel,
} from './types';
import { BUILTIN_DISPOSABLE_DOMAINS, FRAUD_PREVENTION_PACKAGE, FRAUD_SOURCES, FraudSource } from './fraud-sources';
import { clientIpFromRequest, ignoredForwarding, ipInCidr, isCidr, normalizeEmail, normaliseIp, ClientIpOptions, ClientIpRequest } from './net-util';
import { convertLimit, formatMinor, limitScale, normaliseCurrency } from './money';
import { FraudAssessedEvent, FraudCaseOpenedEvent, FraudCaseResolvedEvent, FraudEventSubject, FraudPaymentRefusedEvent } from './events';
import {
    CardChecks,
    avsFromMetadata,
    describeAvs,
    describeCardCountry,
    describeCvc,
    describeRadar,
    describeThreeDs,
    fetchStripeCardChecks,
    postcodesDiffer,
    threeDsFailed,
} from './avs';
import { guardedLookup, validateFeedUrl } from './feed-url';
import { domainHasMx, lookupIpIntel, looksGibberish, IpIntel } from './ip-intel';
import { DEFAULT_TEMPLATES, MessageKind, buildCustomerMessage } from './templates';
import { EmailBrand, renderEmail } from './email-layout';
import { AlertContent, alertEmail, refusedAlert } from './alerts';
import { fanOutOpsEvent, OpsEvent } from './ops-notify';

const loggerCtx = 'FraudPrevention';
/** Postgres advisory-lock key for the feed sync (any fixed 64-bit value; 'HULOFEED' as bytes). */
const FEED_SYNC_LOCK_KEY = '5211883387260327236';

/** Package short id (npm name without the scope) — pref namespace, buy URL, digest id. */
export const SHORT_ID = 'vendure-plugin-fraud-prevention';
export const PLUGIN_DISPLAY_NAME = 'Fraud Prevention';
export const BUY_URL = `https://elite.charity/licence/buy/${SHORT_ID}`;
/** What the free tier loses — shown on the trial/free banners, the widget and the weekly report. */
export const PREMIUM_FEATURES = [
    'Enforce mode: risky orders wait in the review queue (approve captures an authorised payment, reject cancels and refunds)',
    'HTTP fulfilment gate for external fulfilment',
    'Nightly threat feeds and custom feed URLs',
    'Email and chat alerts, monitor-mode alerts included',
    'Weekly report and setup checklist',
];


/** Lazy plugin lookup (avoids a static plugin<->service import cycle at load time). */
function premiumActive(): boolean {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { FraudPreventionPlugin } = require('./plugin');
        return !!FraudPreventionPlugin.hasPremiumAccess();
    } catch {
        return false;
    }
}

/** Fraud-log actions that are not a placed-order assessment: the pre-charge
 *  refusal and the score of an order left unpaid. They count for velocity
 *  but never make an order "assessed" for the fulfilment gate. */
export const UNPLACED_ACTIONS = ['refused', 'unpaid'] as const;

/** Install-wide settings kept in hulo_plugin_prefs (Settings tab). */
export interface GeneralSettings {
    /** IP intelligence (ip-api.com Pro) switched on. Off by default. */
    ipIntelEnabled: boolean;
    /** A key is saved (or comes from the ipApiKey option). Never the key itself. */
    ipIntelKeySet: boolean;
    /** Last four characters of the key in force, for recognition. */
    ipIntelKeyHint: string | null;
    /** The key comes from the plugin's init option and cannot be changed here. */
    ipIntelKeyFromOptions: boolean;
    /** Activity-log retention in days (0 = keep forever). */
    logRetentionDays: number;
}

/** What the proxy notice says (null when there is nothing to point out). */
export interface ProxyHint {
    peers: string[];
    header: string;
    clients: number;
}

/** A peer is pointed out once it forwarded for this many different public clients. */
export const PROXY_HINT_MIN_CLIENTS = 3;

/** Usage counters for one period. Numbers only, never personal data: they go to the
 *  licence server (evaluation + heartbeat) and into the weekly report. */
export interface UsageStats {
    ordersAssessed: number;
    ordersHeld: number;
    ordersBlocked: number;
    riskyValuePence: number;
    casesApproved: number;
    casesRejected: number;
}

const STAT_LABELS: Array<{ key: keyof UsageStats; label: string; format?: 'count' | 'pence' }> = [
    { key: 'ordersHeld', label: 'risky orders held for review' },
    { key: 'ordersBlocked', label: 'high-risk orders blocked' },
    { key: 'riskyValuePence', label: 'of risky orders intercepted', format: 'pence' },
    { key: 'ordersAssessed', label: 'orders risk-scored' },
    { key: 'casesApproved', label: 'review cases approved' },
    { key: 'casesRejected', label: 'review cases rejected' },
];

/** Shape usage counters as digest rows (label + format), in headline order. */
export function toDigestStats(current: UsageStats, previous?: UsageStats | null, currencyCode?: string | null): DigestStat[] {
    return STAT_LABELS.map(s => {
        const value = Number(current[s.key] || 0);
        const base: DigestStat = {
            key: s.key, label: s.label, value,
            previous: previous ? Number(previous[s.key] || 0) : undefined,
            format: s.format || 'count',
        };
        // Money in the store's own currency (the SDK's 'pence' format is pounds-only).
        if (s.format === 'pence') return { ...base, format: 'text', text: formatMinor(value, currencyCode || 'GBP') };
        return base;
    });
}

export interface SetupItem {
    key: string;
    label: string;
    done: boolean;
    hint: string;
    tab?: string;
    url?: string;
}

/** Hooks the plugin class supplies so this file never imports it (static plugin<->service cycle). */
export interface DigestHooks {
    licenceStatus: () => LicenceStatus | null;
    evalState: () => EvaluationState | null;
}

export interface AssessInput {
    channelId: number;
    ip?: string;
    email?: string;
    orderValuePence: number;
    countryCode?: string;
    shippingCountryCode?: string;
    /** Typed billing / shipping postcodes — compared when both present. */
    billingPostalCode?: string;
    shippingPostalCode?: string;
    /** Card checks from the gateway — issuer AVS verdicts, Stripe Radar
     *  risk level, 3-D Secure outcome (see resolveAvsForOrder). */
    avs?: CardChecks | null;
    orderId?: number;
    orderCode?: string;
    /** True when this customer has at least one prior settled order. */
    isReturningCustomer?: boolean;
    /** Dry-run: skip logging + case creation (Simulate tab). */
    dryRun?: boolean;
    /** ISO currency of `orderValuePence` (the order's currency). Value
     *  limits are in the channel's default currency and are converted when
     *  the two differ. Unset = the channel's currency. */
    currencyCode?: string;
    /** The order is not placed yet (pre-charge check, unpaid scoring): it is
     *  not in the placed-order counts, so velocity adds one for itself. */
    unplaced?: boolean;
    /** Anonymous storefront pre-check: only signals about the caller's own
     *  attempt (its IP and that IP's lists/velocity, the e-mail's domain and
     *  shape, value, country). No allowlist, no e-mail lists, no e-mail
     *  velocity/spend and no customer history, so the verdict cannot be used
     *  to learn anything about another person's address. */
    publicCheck?: boolean;
}

export interface ResolveCaseResult {
    ok: boolean;
    message: string;
    caseRow?: any;
    /** Reject only: the order was moved to `Cancelled` (or already was). */
    cancelled?: boolean;
    /** Reject only: the order's state after the decision. */
    orderState?: string;
    /** Reject only: refunds created, in minor units. */
    refunds?: Array<{ paymentId: number; amount: number }>;
    /** Approve only: payment ids settled (captured) by the approval. */
    captured?: number[];
    /** Reject only: Vendure-side steps that did not go through. The case
     *  is still closed; an admin should finish these by hand. */
    warnings?: string[];
}

@Injectable()
export class FraudPreventionService implements OnModuleInit {
    private options: FraudPreventionPluginOptions = {};

    constructor(
        private connection: TransactionalConnection,
        private orderService: OrderService,
        private requestContextService: RequestContextService,
        private eventBus: EventBus,
    ) {}

    /** Publish an extension event; never lets a bus problem reach the caller. */
    publish(event: any): void {
        try { this.eventBus.publish(event); } catch (e: any) { Logger.debug(`event publish failed: ${e?.message}`, loggerCtx); }
    }

    subjectOf(input: AssessInput): FraudEventSubject {
        return {
            channelId: input.channelId, orderId: input.orderId, orderCode: input.orderCode,
            email: input.email, ip: input.ip, orderValue: input.orderValuePence, currencyCode: input.currencyCode,
        };
    }

    setOptions(opts: FraudPreventionPluginOptions) {
        this.options = opts;
    }
    getOptions(): FraudPreventionPluginOptions {
        return this.options;
    }

    async onModuleInit() {
        try {
            await this.ensureSchema();
        } catch (e: any) {
            Logger.error(`Schema init failed: ${e.message}`, loggerCtx);
        }
        await this.prefs.ensureTable();
    }

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    private licenceStore = new LicenceStore((sql, params, opts) => this.db.query(sql, params, opts));
    /** Small per-plugin settings (weekly-report recipient, trial lead email) in the
     *  shared `hulo_plugin_prefs` table. */
    private prefs = new PluginPrefs((sql, params, opts) => this.db.query(sql, params, opts), SHORT_ID);
    getPrefs(): PluginPrefs { return this.prefs; }

    // Buy-from-admin auto-install (hooks are supplied by the controller so
    // this file never imports the plugin class).
    private purchaseClaim: PurchaseClaimClient | null = null;
    initPurchaseClaim(hooks: { packageName: string; instanceId: () => string | null; onLicence: (key: string) => Promise<boolean> }): PurchaseClaimClient {
        if (!this.purchaseClaim) {
            this.purchaseClaim = new PurchaseClaimClient({ ...hooks, query: (sql, params, opts) => this.db.query(sql, params, opts) });
        }
        return this.purchaseClaim;
    }

    async loadStoredLicenceKey(): Promise<string | null> {
        await this.licenceStore.ensureTable();
        return this.licenceStore.load('vendure-plugin-fraud-prevention');
    }

    async saveStoredLicenceKey(key: string): Promise<void> {
        await this.licenceStore.ensureTable();
        await this.licenceStore.save('vendure-plugin-fraud-prevention', key);
    }

    async clearStoredLicenceKey(): Promise<void> {
        await this.licenceStore.clear('vendure-plugin-fraud-prevention');
    }

    /** Anonymous usage aggregates for the evaluation drip and the daily heartbeat
     *  (numbers only, last 30 days). Licensed installs keep reporting after purchase
     *  so renewal and win-back emails can say what the plugin did. */
    async evalStats(): Promise<Record<string, number>> {
        const to = new Date();
        const from = new Date(to.getTime() - 30 * 86_400_000);
        return { ...(await this.usageStats(from, to)) };
    }

    /**
     * Usage counters for the window `[from, to)`. Held/blocked/assessed come from the
     * assessment log (what the Overview tiles count); the intercepted value is the sum
     * of the Vendure order totals behind every review case opened in the window; the
     * case decisions count by when they were reviewed. Each query fails soft to zero.
     */
    async usageStats(from: Date, to: Date): Promise<UsageStats> {
        const zero: UsageStats = { ordersAssessed: 0, ordersHeld: 0, ordersBlocked: 0, riskyValuePence: 0, casesApproved: 0, casesRejected: 0 };
        const [log] = await this.db.query(
            `SELECT COUNT(*) AS assessed,
                    SUM(CASE WHEN action = 'review' THEN 1 ELSE 0 END) AS held,
                    SUM(CASE WHEN action = 'block' THEN 1 ELSE 0 END) AS blocked
             FROM fraud_log WHERE createdAt >= ? AND createdAt < ?
               AND action IN ('allow','flag','review','block')`,
            [from, to],
        ).catch(() => [null]);
        const [risky] = await this.db.query(
            `SELECT COALESCE(SUM(o.\`totalWithTax\`), 0) AS pence
             FROM fraud_blocked_orders bo JOIN \`order\` o ON o.id = bo.orderId
             WHERE bo.createdAt >= ? AND bo.createdAt < ?`,
            [from, to],
        ).catch(() => [null]);
        const [cases] = await this.db.query(
            `SELECT SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
                    SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
             FROM fraud_blocked_orders WHERE reviewedAt >= ? AND reviewedAt < ?`,
            [from, to],
        ).catch(() => [null]);
        if (!log && !risky && !cases) return zero;
        return {
            ordersAssessed: Number(log?.assessed || 0),
            ordersHeld: Number(log?.held || 0),
            ordersBlocked: Number(log?.blocked || 0),
            riskyValuePence: Math.round(Number(risky?.pence || 0)),
            casesApproved: Number(cases?.approved || 0),
            casesRejected: Number(cases?.rejected || 0),
        };
    }

    /** Top three non-zero 30-day figures, formatted, for the licence banner ("So far: …"). */
    async recentStats(): Promise<Array<{ label: string; value: string }>> {
        const to = new Date();
        const rows = toDigestStats(await this.usageStats(new Date(to.getTime() - 30 * 86_400_000), to), null, await this.defaultCurrency());
        return rows.filter(s => s.value > 0).slice(0, 3).map(s => ({ label: s.label, value: formatStat(s) }));
    }

    // ── Setup checklist ────────────────────────────────────────────────
    /** Real checks against the live configuration and tables. The same items drive the
     *  digest's "next steps". `premium` marks what the free tier cannot complete. */
    async setupChecklist(premium: boolean): Promise<{ items: SetupItem[]; complete: boolean }> {
        // Premium only (licence or evaluation): without it there is no checklist at all.
        if (!premium) return { items: [], complete: true };
        const configs = await this.getAllConfigs().catch(() => [] as FraudChannelConfig[]);
        const modeOn = configs.some(c => c.enabled && c.mode !== 'off');
        const enforceOn = configs.some(c => c.enabled && c.mode === 'enforce');
        const notif = await this.getNotificationConfig().catch(() => ({ adminEmail: '' }));
        const [feed] = await this.db.query(`SELECT MAX(syncedAt) AS last FROM fraud_feed_state`).catch(() => [null]);
        const lastSync = feed?.last ? new Date(feed.last).getTime() : 0;
        const feedsFresh = lastSync > Date.now() - 7 * 86_400_000;
        const worked = await this.db.query(
            `SELECT id FROM fraud_blocked_orders WHERE status IN ('approved', 'rejected') LIMIT 1`,
        ).catch(() => []);
        const base = (this.options.publicBaseUrl || '').replace(/\/$/, '');
        const url = base ? `${base}/admin/extensions/fraud-prevention` : undefined;
        const items: SetupItem[] = [
            { key: 'mode', label: 'Scoring switched on for a channel', done: modeOn, tab: 'rules', url,
              hint: 'Pick Monitor, Hold or Enforce under Rules. Off means orders are scored in the background but nothing is held.' },
            { key: 'enforce', label: 'Enforce mode on at least one channel', done: enforceOn, tab: 'rules', url,
              hint: 'Hold refuses block-level orders before the charge. Enforce also keeps risky placed orders in the review queue until you approve them.' },
            { key: 'alertEmail', label: 'Alert email set', done: !!notif.adminEmail, tab: 'settings', url,
              hint: 'Under Settings → Notifications → Email, enter the address that should hear about held orders (needs SMTP on the server).' },
            { key: 'feeds', label: 'Threat feeds synced in the last 7 days', done: feedsFresh, tab: 'lists', url,
              hint: 'Press "Sync all now" under Lists; afterwards the feeds refresh nightly at 03:00.' },
            { key: 'firstCase', label: 'First review case worked', done: worked.length > 0, tab: 'review', url,
              hint: 'Approve or reject a held order in the Review queue. Approve releases it; reject cancels and refunds it in Vendure.' },
        ];
        return { items, complete: items.every(i => i.done) };
    }

    // ── Weekly report ──────────────────────────────────────────────────
    private digest: WeeklyDigest | null = null;
    private digestHooks: DigestHooks | null = null;

    /** Wire the weekly report (hooks come from the plugin class). Idempotent. */
    initDigest(hooks: DigestHooks): WeeklyDigest {
        if (this.digest) return this.digest;
        this.digestHooks = hooks;
        this.digest = new WeeklyDigest({
            pluginId: SHORT_ID,
            pluginName: PLUGIN_DISPLAY_NAME,
            prefs: this.prefs,
            collect: (from, to) => this.collectDigest(from, to),
            send: (to, mail) => this.sendDigestMail(to, mail),
            defaultRecipient: () => this.defaultDigestRecipient(),
        });
        return this.digest;
    }

    private digestTimer: NodeJS.Timeout | null = null;

    /**
     * Worker only — the caller checks ProcessContext. The weekly report is a
     * premium feature: the scheduler wakes hourly and only lets the SDK's
     * WeeklyDigest send while a licence or the evaluation is active. When
     * the licence lapses it simply stops; settings and history are kept.
     */
    startDigest(): void {
        if (!this.digest || this.digestTimer) return;
        const tick = () => { if (premiumActive()) void this.digest?.tick().catch(() => undefined); };
        const first = setTimeout(tick, 90_000);
        if (typeof first.unref === 'function') first.unref();
        this.digestTimer = setInterval(tick, 60 * 60_000);
        if (typeof this.digestTimer.unref === 'function') this.digestTimer.unref();
    }

    async digestSettings(): Promise<WeeklyDigestSettings | null> { return this.digest ? this.digest.settings() : null; }
    async updateDigestSettings(patch: { enabled?: boolean; recipient?: string | null }): Promise<WeeklyDigestSettings | null> {
        return this.digest ? this.digest.updateSettings(patch) : null;
    }
    async sendDigestNow(to?: string | null) { return this.digest ? this.digest.sendNow(to) : null; }

    /** This week's report rendered without sending (admin "Preview"). */
    async previewDigest(): Promise<DigestMail> {
        const periodEnd = new Date();
        const periodStart = new Date(periodEnd.getTime() - 7 * 86_400_000);
        const partial = await this.collectDigest(periodStart, periodEnd);
        return composeDigest({ ...partial, pluginName: PLUGIN_DISPLAY_NAME, shortId: SHORT_ID, periodStart, periodEnd });
    }

    /** Tier exactly as `meta` computes it: a valid licence is paid, an active evaluation is trial. */
    effectiveTier(): 'paid' | 'trial' | 'free' {
        const status = this.digestHooks?.licenceStatus() ?? null;
        if (status?.valid) return 'paid';
        return this.digestHooks?.evalState()?.active ? 'trial' : 'free';
    }

    private async collectDigest(from: Date, to: Date) {
        const current = await this.usageStats(from, to);
        const previous = await this.usageStats(new Date(from.getTime() - (to.getTime() - from.getTime())), from);
        const tier = this.effectiveTier();
        const checklist = await this.setupChecklist(tier !== 'free').catch(() => ({ items: [] as SetupItem[], complete: true }));
        const tips: DigestTip[] = checklist.items.filter(i => !i.done).slice(0, 3)
            .map(i => ({ title: i.label, body: i.hint, url: i.url }));
        const base = (this.options.publicBaseUrl || '').replace(/\/$/, '');
        return {
            stats: toDigestStats(current, previous, await this.defaultCurrency()),
            tips,
            tier,
            licence: describeLicence(this.digestHooks?.licenceStatus() ?? null),
            evalState: this.digestHooks?.evalState() ?? null,
            adminUrl: base ? `${base}/admin/extensions/fraud-prevention` : null,
            premiumFeatures: PREMIUM_FEATURES,
        };
    }

    /** The plugin's own SMTP transport (smtp option / SMTP_* env), else the SDK env
     *  transport. Throws when neither exists so "Send me a test" can say why. */
    private async sendDigestMail(to: string, mail: DigestMail): Promise<void> {
        const smtp = this.smtpSettings();
        if (smtp) {
            await this.sendWithDeadline({ from: smtp.from, to, subject: mail.subject, text: mail.text, html: mail.html });
            return;
        }
        const env = smtpTransportFromEnv();
        if (!env) throw new Error('SMTP is not configured — set the plugin smtp option or SMTP_SERVER/SMTP_USER/SMTP_PASSWORD');
        await env.sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html });
    }

    /** Configured alert address → defaultAdminEmail option → licence customer → trial lead. */
    private async defaultDigestRecipient(): Promise<string | null> {
        const rows = await this.db.query(`SELECT adminEmail FROM fraud_notification_config LIMIT 1`).catch(() => []);
        const configured = String(rows?.[0]?.adminEmail || '').trim();
        if (configured) return configured;
        if (this.options.defaultAdminEmail) return this.options.defaultAdminEmail;
        const customer = describeLicence(this.digestHooks?.licenceStatus() ?? null)?.customer;
        if (customer) return customer;
        return this.prefs.get('eval.leadEmail');
    }

    /** Licence-lifecycle sentence for the banner / widget (null when nothing needs saying). */
    lifecycleNotice() {
        return licenceLifecycleNotice(
            describeLicence(this.digestHooks?.licenceStatus() ?? null),
            this.digestHooks?.evalState() ?? null,
            SHORT_ID,
        );
    }

    // ── Schema ──────────────────────────────────────────────────────────
    /**
     * Table names are inherited from the pre-plugin implementation so an
     * upgrade preserves live data (configs, 15k+ feed rows, audit log).
     * New columns arrive via ADD COLUMN IF NOT EXISTS (MariaDB).
     */
    async ensureSchema() {
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_config (
                channelId INT PRIMARY KEY,
                maxOrdersPerIpPerHour INT DEFAULT 5,
                maxOrdersPerEmailPerDay INT DEFAULT 10,
                maxOrdersPerIpPerDay INT DEFAULT 20,
                maxOrderValuePence INT DEFAULT 500000,
                maxDailyValuePerEmailPence INT DEFAULT 1000000,
                requireEmailVerificationAbovePence INT DEFAULT 100000,
                enforce3dSecure TINYINT DEFAULT 1,
                blockDisposableEmails TINYINT DEFAULT 1,
                blockVpnProxy TINYINT DEFAULT 0,
                blockHighRiskCountries TINYINT DEFAULT 0,
                highRiskCountries TEXT,
                maxFailedPaymentsPerIpPerHour INT DEFAULT 3,
                cooldownMinutesAfterFailedPayment INT DEFAULT 15,
                enabled TINYINT DEFAULT 1
            )`);
        const alters = [
            `ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS mode VARCHAR(16) DEFAULT 'monitor'`,
            `ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS reviewThreshold INT DEFAULT 40`,
            `ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS blockThreshold INT DEFAULT 70`,
            `ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS holdFulfilment TINYINT DEFAULT 1`,
            `ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS signalWeights TEXT`,
            `ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS avsLookup TINYINT DEFAULT 1`,
        ];
        for (const sql of alters) await this.db.query(sql);

        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_log (
                id INT AUTO_INCREMENT PRIMARY KEY,
                channelId INT,
                orderId INT NULL,
                ip VARCHAR(255),
                email VARCHAR(255),
                riskScore INT,
                riskLevel VARCHAR(20),
                reasons TEXT,
                action VARCHAR(50),
                createdAt DATETIME
            )`);
        await this.db.query(`ALTER TABLE fraud_log ADD COLUMN IF NOT EXISTS signals TEXT`);
        await this.db.query(`ALTER TABLE fraud_log ADD COLUMN IF NOT EXISTS orderCode VARCHAR(32) NULL`);
        await this.db.query(`ALTER TABLE fraud_log ADD INDEX IF NOT EXISTS idx_fraud_log_created (createdAt)`);
        // The host fulfilment gate and the order panel look assessments up by order.
        await this.db.query(`ALTER TABLE fraud_log ADD INDEX IF NOT EXISTS idx_fraud_log_order (orderId)`).catch(() => undefined);
        await this.db.query(`ALTER TABLE fraud_log ADD INDEX IF NOT EXISTS idx_fraud_log_channel (channelId, createdAt)`);
        // Velocity counts unpaid / refused attempts by address from the log.
        await this.db.query(`ALTER TABLE fraud_log ADD INDEX IF NOT EXISTS idx_fraud_log_ip (ip, createdAt)`).catch(() => undefined);

        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_blocked_orders (
                id INT AUTO_INCREMENT PRIMARY KEY,
                orderId INT,
                channelId INT,
                ip VARCHAR(255),
                email VARCHAR(255),
                riskScore INT,
                reasons TEXT,
                status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending',
                reviewedAt DATETIME NULL,
                reviewNotes TEXT NULL,
                createdAt DATETIME
            )`);
        await this.db.query(`ALTER TABLE fraud_blocked_orders ADD COLUMN IF NOT EXISTS orderCode VARCHAR(32) NULL`);
        await this.db.query(`ALTER TABLE fraud_blocked_orders ADD COLUMN IF NOT EXISTS riskLevel VARCHAR(20) DEFAULT 'review'`);
        await this.db.query(`ALTER TABLE fraud_blocked_orders ADD COLUMN IF NOT EXISTS signals TEXT`);
        await this.db.query(`ALTER TABLE fraud_blocked_orders ADD INDEX IF NOT EXISTS idx_fraud_cases_status (status, createdAt)`);
        await this.db.query(`ALTER TABLE fraud_blocked_orders ADD INDEX IF NOT EXISTS idx_fraud_cases_order (orderId, status)`).catch(() => undefined);

        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_blocklist (
                id INT AUTO_INCREMENT PRIMARY KEY,
                listType VARCHAR(50),
                value VARCHAR(255),
                source VARCHAR(100),
                note VARCHAR(255),
                createdAt DATETIME,
                updatedAt DATETIME,
                INDEX idx_bl_type_value (listType, value)
            )`);
        // Feed replacement deletes by source: without this index the DELETE scanned and
        // locked the whole table and deadlocked against the hot path most nights.
        await this.db.query(`ALTER TABLE fraud_blocklist ADD INDEX IF NOT EXISTS idx_bl_source (source)`).catch(() => undefined);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_feed_state (
                source VARCHAR(100) PRIMARY KEY,
                contentHash VARCHAR(64),
                entries INT DEFAULT 0,
                syncedAt DATETIME
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_whitelist (
                id INT AUTO_INCREMENT PRIMARY KEY,
                type VARCHAR(50),
                value VARCHAR(255),
                note VARCHAR(255),
                createdAt DATETIME,
                INDEX idx_wl_type_value (type, value)
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_ip_intel (
                ip VARCHAR(64) PRIMARY KEY,
                countryCode VARCHAR(4) NULL,
                isVpnOrProxy TINYINT DEFAULT 0,
                isHosting TINYINT DEFAULT 0,
                checkedAt DATETIME
            )`);
        await this.db.query(`ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS autoApproveAfterHours INT DEFAULT 0`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_notification_config (
                id INT PRIMARY KEY DEFAULT 1,
                adminEmail VARCHAR(255),
                notifyOnBlocked TINYINT DEFAULT 1,
                notifyOnHighRisk TINYINT DEFAULT 1,
                notifyOnApproval TINYINT DEFAULT 1
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_custom_feed (
                id INT AUTO_INCREMENT PRIMARY KEY,
                name VARCHAR(120) NOT NULL,
                url VARCHAR(1024) NOT NULL,
                listType VARCHAR(20) NOT NULL DEFAULT 'ip',
                enabled TINYINT NOT NULL DEFAULT 1,
                lastSyncedAt DATETIME NULL,
                lastCount INT NULL,
                lastError VARCHAR(255) NULL,
                createdAt DATETIME NOT NULL,
                updatedAt DATETIME NOT NULL
            )`);
        await this.db.query(`ALTER TABLE fraud_notification_config ADD COLUMN IF NOT EXISTS slackWebhookUrl VARCHAR(512) NULL`);
        await this.db.query(`ALTER TABLE fraud_notification_config ADD COLUMN IF NOT EXISTS notifyOnRejection TINYINT DEFAULT 1`);
        await this.db.query(`ALTER TABLE fraud_notification_config ADD COLUMN IF NOT EXISTS blocklistOnReject TINYINT DEFAULT 0`);
        for (const col of ['discordWebhookUrl VARCHAR(512)', 'teamsWebhookUrl VARCHAR(512)',
                           'telegramBotToken VARCHAR(128)', 'telegramChatId VARCHAR(64)',
                           'genericWebhookUrl VARCHAR(512)', 'genericWebhookSecret VARCHAR(128)']) {
            await this.db.query(`ALTER TABLE fraud_notification_config ADD COLUMN IF NOT EXISTS ${col} NULL`);
        }
        await this.db.query(`ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS notifyCustomerOnHold VARCHAR(8) DEFAULT 'block'`);
        await this.db.query(`ALTER TABLE fraud_config ADD COLUMN IF NOT EXISTS reviewHours INT DEFAULT 24`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS fraud_message_templates (
                channelId INT NOT NULL,
                kind VARCHAR(16) NOT NULL,
                subject VARCHAR(255),
                body TEXT,
                PRIMARY KEY (channelId, kind)
            )`);
        // The failed-payments signal and the overview count Vendure `payment` rows by createdAt, which Vendure
        // never indexes. Best effort: MariaDB (>= 10.1) and Postgres accept IF NOT EXISTS; MySQL 8 does not, so
        // a plain CREATE INDEX is tried once and a duplicate-name error is ignored.
        try {
            await this.db.query(`CREATE INDEX IF NOT EXISTS idx_fp_payment_created ON payment (\`createdAt\`)`);
        } catch (e: any) {
            try {
                await this.db.query(`CREATE INDEX idx_fp_payment_created ON payment (\`createdAt\`)`);
            } catch (e2: any) {
                Logger.debug(`payment(createdAt) index not created: ${e2?.message || e?.message}`, loggerCtx);
            }
        }
    }

    // ── Config ──────────────────────────────────────────────────────────
    private rowToConfig(row: any, channelCode?: string): FraudChannelConfig {
        let weights: Record<string, number> = {};
        try {
            weights = row.signalWeights ? JSON.parse(row.signalWeights) : {};
        } catch { /* corrupted JSON -> defaults */ }
        return {
            channelId: row.channelId,
            channelCode,
            enabled: !!row.enabled,
            mode: (FRAUD_MODES.includes(row.mode) ? row.mode : 'monitor') as FraudMode,
            reviewThreshold: row.reviewThreshold ?? 40,
            blockThreshold: row.blockThreshold ?? 70,
            holdFulfilment: row.holdFulfilment == null ? true : !!row.holdFulfilment,
            maxOrdersPerIpPerHour: row.maxOrdersPerIpPerHour ?? DEFAULT_CONFIG.maxOrdersPerIpPerHour,
            maxOrdersPerIpPerDay: row.maxOrdersPerIpPerDay ?? DEFAULT_CONFIG.maxOrdersPerIpPerDay,
            maxOrdersPerEmailPerDay: row.maxOrdersPerEmailPerDay ?? DEFAULT_CONFIG.maxOrdersPerEmailPerDay,
            maxDailyValuePerEmailPence: row.maxDailyValuePerEmailPence ?? DEFAULT_CONFIG.maxDailyValuePerEmailPence,
            maxOrderValuePence: row.maxOrderValuePence ?? DEFAULT_CONFIG.maxOrderValuePence,
            requireEmailVerificationAbovePence: row.requireEmailVerificationAbovePence ?? DEFAULT_CONFIG.requireEmailVerificationAbovePence,
            blockDisposableEmails: !!row.blockDisposableEmails,
            blockVpnProxy: !!row.blockVpnProxy,
            blockHighRiskCountries: !!row.blockHighRiskCountries,
            highRiskCountries: row.highRiskCountries || '',
            enforce3dSecure: !!row.enforce3dSecure,
            maxFailedPaymentsPerIpPerHour: row.maxFailedPaymentsPerIpPerHour ?? DEFAULT_CONFIG.maxFailedPaymentsPerIpPerHour,
            cooldownMinutesAfterFailedPayment: row.cooldownMinutesAfterFailedPayment ?? DEFAULT_CONFIG.cooldownMinutesAfterFailedPayment,
            avsLookup: row.avsLookup == null ? true : !!row.avsLookup,
            autoApproveAfterHours: row.autoApproveAfterHours ?? 0,
            notifyCustomerOnHold: (['never', 'block', 'always'].includes(row.notifyCustomerOnHold) ? row.notifyCustomerOnHold : 'block'),
            reviewHours: row.reviewHours ?? 24,
            signalWeights: weights,
        };
    }

    async getAllConfigs(): Promise<FraudChannelConfig[]> {
        const channels = await this.db.query(
            `SELECT id AS channelId, code AS channelCode, \`defaultCurrencyCode\` AS currencyCode FROM channel ORDER BY id`,
        );
        const rows = await this.db.query(`SELECT * FROM fraud_config`).catch(() => []);
        return channels.map((ch: any) => {
            const existing = rows.find((r: any) => Number(r.channelId) === Number(ch.channelId));
            const currencyCode = normaliseCurrency(ch.currencyCode) || undefined;
            if (existing) return { ...this.rowToConfig(existing, ch.channelCode), currencyCode };
            return { ...this.defaultConfigFor(currencyCode), channelId: ch.channelId, channelCode: ch.channelCode, currencyCode };
        });
    }

    /** Defaults with the value limits scaled to the channel's currency (a yen
     *  channel must not flag every ordinary order as high value). */
    defaultConfigFor(currencyCode?: string | null): Omit<FraudChannelConfig, 'channelId' | 'channelCode'> {
        const k = limitScale(currencyCode);
        return {
            ...DEFAULT_CONFIG,
            maxDailyValuePerEmailPence: DEFAULT_CONFIG.maxDailyValuePerEmailPence * k,
            maxOrderValuePence: DEFAULT_CONFIG.maxOrderValuePence * k,
            requireEmailVerificationAbovePence: DEFAULT_CONFIG.requireEmailVerificationAbovePence * k,
            signalWeights: {},
        };
    }

    /** The default channel's currency (reports and the widget). */
    async defaultCurrency(): Promise<string | undefined> {
        return this.cached('currency:default', 300_000, async () => {
            const [row] = await this.db.query(`SELECT \`defaultCurrencyCode\` AS currencyCode FROM channel ORDER BY id LIMIT 1`).catch(() => []);
            return normaliseCurrency(row?.currencyCode) || undefined;
        });
    }

    private async channelCurrency(channelId: number): Promise<string | undefined> {
        return this.cached(`currency:${channelId}`, 300_000, async () => {
            const [row] = await this.db.query(`SELECT \`defaultCurrencyCode\` AS currencyCode FROM channel WHERE id = ?`, [channelId]).catch(() => []);
            return normaliseCurrency(row?.currencyCode) || undefined;
        });
    }

    /** Small in-process memo for read-mostly rows (config, notification settings, stats). */
    private memo = new Map<string, { at: number; value: any }>();
    private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
        const hit = this.memo.get(key);
        if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
        const value = await fn();
        this.memo.set(key, { at: Date.now(), value });
        return value;
    }
    private forget(prefix: string) { for (const k of this.memo.keys()) if (k.startsWith(prefix)) this.memo.delete(k); }

    async getConfig(channelId: number): Promise<FraudChannelConfig> {
        return this.cached(`config:${channelId}`, 30_000, async () => {
            const rows = await this.db.query(`SELECT * FROM fraud_config WHERE channelId = ?`, [channelId]).catch(() => []);
            const currencyCode = await this.channelCurrency(channelId).catch(() => undefined);
            if (rows.length) return { ...this.rowToConfig(rows[0]), currencyCode };
            return { ...this.defaultConfigFor(currencyCode), channelId, currencyCode };
        });
    }

    async saveConfig(c: FraudChannelConfig): Promise<void> {
        // Bounds: thresholds are percentages and review must not sit above block.
        const num = (v: any, d: number, lo = 0, hi = 1_000_000_000) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
        c.reviewThreshold = num(c.reviewThreshold, DEFAULT_CONFIG.reviewThreshold, 0, 100);
        c.blockThreshold = num(c.blockThreshold, DEFAULT_CONFIG.blockThreshold, 0, 100);
        if (c.reviewThreshold > c.blockThreshold) c.reviewThreshold = c.blockThreshold;
        for (const k of ['maxOrdersPerIpPerHour', 'maxOrdersPerIpPerDay', 'maxOrdersPerEmailPerDay', 'maxDailyValuePerEmailPence', 'maxOrderValuePence', 'requireEmailVerificationAbovePence', 'maxFailedPaymentsPerIpPerHour', 'cooldownMinutesAfterFailedPayment', 'autoApproveAfterHours'] as const) {
            (c as any)[k] = num((c as any)[k], (DEFAULT_CONFIG as any)[k] ?? 0);
        }
        if (!FRAUD_MODES.includes(String(c.mode) as FraudMode)) c.mode = DEFAULT_CONFIG.mode;
        this.forget('config:'); this.forget('stats:');
        await this.db.query(
            `INSERT INTO fraud_config (channelId, enabled, mode, reviewThreshold, blockThreshold, holdFulfilment,
                maxOrdersPerIpPerHour, maxOrdersPerIpPerDay, maxOrdersPerEmailPerDay, maxDailyValuePerEmailPence,
                maxOrderValuePence, requireEmailVerificationAbovePence, blockDisposableEmails, blockVpnProxy,
                blockHighRiskCountries, highRiskCountries, enforce3dSecure, maxFailedPaymentsPerIpPerHour,
                cooldownMinutesAfterFailedPayment, autoApproveAfterHours, notifyCustomerOnHold, reviewHours, signalWeights, avsLookup)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                enabled=VALUES(enabled), mode=VALUES(mode), reviewThreshold=VALUES(reviewThreshold),
                blockThreshold=VALUES(blockThreshold), holdFulfilment=VALUES(holdFulfilment),
                maxOrdersPerIpPerHour=VALUES(maxOrdersPerIpPerHour), maxOrdersPerIpPerDay=VALUES(maxOrdersPerIpPerDay),
                maxOrdersPerEmailPerDay=VALUES(maxOrdersPerEmailPerDay), maxDailyValuePerEmailPence=VALUES(maxDailyValuePerEmailPence),
                maxOrderValuePence=VALUES(maxOrderValuePence), requireEmailVerificationAbovePence=VALUES(requireEmailVerificationAbovePence),
                blockDisposableEmails=VALUES(blockDisposableEmails), blockVpnProxy=VALUES(blockVpnProxy),
                blockHighRiskCountries=VALUES(blockHighRiskCountries), highRiskCountries=VALUES(highRiskCountries),
                enforce3dSecure=VALUES(enforce3dSecure), maxFailedPaymentsPerIpPerHour=VALUES(maxFailedPaymentsPerIpPerHour),
                cooldownMinutesAfterFailedPayment=VALUES(cooldownMinutesAfterFailedPayment),
                autoApproveAfterHours=VALUES(autoApproveAfterHours), notifyCustomerOnHold=VALUES(notifyCustomerOnHold),
                reviewHours=VALUES(reviewHours), signalWeights=VALUES(signalWeights), avsLookup=VALUES(avsLookup)`,
            [
                c.channelId, c.enabled ? 1 : 0, c.mode, c.reviewThreshold, c.blockThreshold, c.holdFulfilment ? 1 : 0,
                c.maxOrdersPerIpPerHour, c.maxOrdersPerIpPerDay, c.maxOrdersPerEmailPerDay, c.maxDailyValuePerEmailPence,
                c.maxOrderValuePence, c.requireEmailVerificationAbovePence, c.blockDisposableEmails ? 1 : 0,
                c.blockVpnProxy ? 1 : 0, c.blockHighRiskCountries ? 1 : 0, c.highRiskCountries || '',
                c.enforce3dSecure ? 1 : 0, c.maxFailedPaymentsPerIpPerHour, c.cooldownMinutesAfterFailedPayment,
                c.autoApproveAfterHours || 0, (c as any).notifyCustomerOnHold || 'block',
                (c as any).reviewHours || 24, JSON.stringify(c.signalWeights || {}),
                c.avsLookup === false ? 0 : 1,
            ],
            { conflictColumns: ['channelId'] },
        );
    }

    // ── Assessment engine ───────────────────────────────────────────────
    private weight(cfg: FraudChannelConfig, key: string): number {
        return cfg.signalWeights?.[key] ?? DEFAULT_WEIGHTS[key] ?? 0;
    }

    async assess(input: AssessInput): Promise<FraudAssessment> {
        const cfg = await this.getConfig(input.channelId);
        const signals: FraudSignal[] = [];
        const push = (key: string, label: string, detail: string) => {
            const points = this.weight(cfg, key);
            if (points !== 0) signals.push({ key, label, points, detail });
        };

        // Even when protection is disabled we still evaluate every rule —
        // "off" must never mean "blind". The result is recorded as a
        // shadow assessment (no action, no holds) so admins can see what
        // protection WOULD have caught and be nudged to switch it on.
        const protectionOff = !cfg.enabled || cfg.mode === 'off';

        const norm = input.email ? normalizeEmail(input.email) : null;
        const pub = input.publicCheck === true;
        // Limits are in the channel's currency; amounts in signal details in the order's.
        const orderCurrency = normaliseCurrency(input.currencyCode) || cfg.currencyCode || undefined;
        const limit = (v: number) => convertLimit(v, cfg.currencyCode, orderCurrency);
        const money = (v: number) => formatMinor(v, orderCurrency);
        if (input.ip) input.ip = normaliseIp(input.ip);

        // The two network lookups start now and are awaited where their signals are scored,
        // so they overlap each other and every database signal instead of running in series.
        const intelP: Promise<IpIntel> | null = input.ip ? this.getIpIntel(input.ip).catch(() => ({ ip: input.ip!, countryCode: null, isVpnOrProxy: false, isHosting: false, resolved: false })) : null;
        const mxP: Promise<boolean | null> | null = norm ? domainHasMx(norm.domain).catch(() => null) : null;

        // 0. Allowlist — trusted identities bypass everything.
        if (!pub && await this.isAllowlisted(norm?.email, norm?.domain, input.ip)) {
            return { score: 0, level: 'low', signals: [], allowlisted: true, action: 'allow', mode: cfg.mode };
        }

        // 1. Blocklists (manual + feeds), incl. CIDR ranges. The e-mail lists
        //    are not consulted for an anonymous pre-check (list-status oracle).
        if (norm && !pub) {
            const hits = await this.db.query(
                `SELECT listType, source, value FROM fraud_blocklist
                 WHERE (listType = 'email' AND value IN (?, ?)) OR (listType = 'email_domain' AND value = ?) LIMIT 3`,
                [norm.email, norm.canonical, norm.domain],
            ).catch(() => []);
            for (const h of hits) {
                push(h.listType === 'email' ? 'blocklist_email' : 'blocklist_email_domain',
                    'Blocklisted email', `${h.value} (${h.source})`);
            }
        }
        if (input.ip) {
            const exact = await this.db.query(
                `SELECT source, value FROM fraud_blocklist WHERE listType = 'ip' AND value = ? LIMIT 1`,
                [input.ip],
            ).catch(() => []);
            if (exact.length) {
                push('blocklist_ip', 'Blocklisted IP', `${input.ip} (${exact[0].source})`);
            } else {
                // CIDR ranges: narrow the candidates in SQL first so we never scan
                // all rows (IPv4: same /8 prefix, catch-all 0.x and IPv4-mapped
                // ranges; IPv6: every IPv6 range), then verify precisely in JS.
                const isV6 = input.ip.includes(':');
                const firstOctet = input.ip.split('.')[0];
                const ranges = await this.db.query(
                    isV6
                        ? `SELECT source, value FROM fraud_blocklist
                           WHERE listType = 'ip_range' AND value LIKE '%:%'
                           LIMIT 2000`
                        : `SELECT source, value FROM fraud_blocklist
                           WHERE listType = 'ip_range' AND (value LIKE ? OR value LIKE '0.%' OR value LIKE '::ffff:%')
                           LIMIT 2000`,
                    isV6 ? [] : [`${firstOctet}.%`],
                ).catch(() => []);
                const hit = ranges.find((r: any) => ipInCidr(input.ip!, r.value));
                if (hit) push('blocklist_ip_range', 'IP in blocklisted range', `${input.ip} ∈ ${hit.value} (${hit.source})`);
            }
        }

        // 2. Disposable email — feed rows count via blocklist above; the
        //    built-in set is the safety net for fresh installs.
        if (cfg.blockDisposableEmails && norm && BUILTIN_DISPOSABLE_DOMAINS.has(norm.domain)
            && !signals.some(s => s.key === 'blocklist_email_domain')) {
            push('disposable_email', 'Disposable email domain', norm.domain);
        }

        // 3. Plus-addressing / dot tricks — weak signal on its own, matters
        //    in combination with velocity.
        if (norm?.usedPlusAddressing) {
            push('plus_addressing', 'Plus-addressed email', `${norm.email} → ${norm.canonical}`);
        }

        // 4. Velocity — IP.
        if (input.ip) {
            const [hourRow] = await this.db.query(
                `SELECT COUNT(*) AS cnt FROM \`order\`
                 WHERE \`customFieldsIp\` = ? AND \`orderPlacedAt\` > DATE_SUB(NOW(), INTERVAL 1 HOUR)`,
                [input.ip],
            );
            const self = input.unplaced ? 1 : 0;
            const attempts = await this.unplacedAttemptsByIp(input.ip, input.orderId);
            const hourCnt = Number(hourRow?.cnt || 0) + attempts.hour + self;
            if (hourCnt >= cfg.maxOrdersPerIpPerHour) {
                push('ip_velocity_hour', 'IP velocity (hour)', `${hourCnt} orders/hour (limit ${cfg.maxOrdersPerIpPerHour})`);
            } else if (hourCnt >= Math.ceil(cfg.maxOrdersPerIpPerHour * 0.7)) {
                push('ip_velocity_warm', 'IP velocity warming', `${hourCnt} orders this hour`);
            }
            const [dayRow] = await this.db.query(
                `SELECT COUNT(*) AS cnt FROM \`order\`
                 WHERE \`customFieldsIp\` = ? AND \`orderPlacedAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
                [input.ip],
            );
            const dayCnt = Number(dayRow?.cnt || 0) + attempts.day + self;
            if (dayCnt >= cfg.maxOrdersPerIpPerDay) {
                push('ip_velocity_day', 'IP velocity (24h)', `${dayCnt} orders/24h (limit ${cfg.maxOrdersPerIpPerDay})`);
            }
        }

        // 5. Velocity — email identity. Uses the CANONICAL address so
        //    person+1@gmail / person+2@gmail count as one identity. Skipped
        //    for an anonymous pre-check (it would reveal the address's spend).
        if (norm && !pub) {
            const like = norm.canonical === norm.email
                ? [norm.email]
                : [norm.email, norm.canonical];
            // The order being scored is counted once: excluded from the query (when it
            // is already placed) and its own value added below. Spend is summed in the
            // order's own currency only.
            const params: any[] = [...like];
            let extra = '';
            if (input.orderId) { extra += ' AND o.id <> ?'; params.push(input.orderId); }
            if (orderCurrency) { extra += ' AND o.`currencyCode` = ?'; params.push(orderCurrency); }
            const [emailRow] = await this.db.query(
                `SELECT COUNT(*) AS cnt, COALESCE(SUM(o.\`subTotalWithTax\`), 0) AS totalValue
                 FROM \`order\` o JOIN customer c ON c.id = o.\`customerId\`
                 WHERE c.\`emailAddress\` IN (${like.map(() => '?').join(',')})
                   AND o.\`orderPlacedAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR)${extra}`,
                params,
            );
            const cnt = Number(emailRow?.cnt || 0) + (input.orderId || input.unplaced ? 1 : 0);
            const val = Number(emailRow?.totalValue || 0);
            if (cnt >= cfg.maxOrdersPerEmailPerDay) {
                push('email_velocity_day', 'Email velocity (24h)', `${cnt} orders/24h (limit ${cfg.maxOrdersPerEmailPerDay})`);
            }
            const dayLimit = limit(cfg.maxDailyValuePerEmailPence);
            if (val + input.orderValuePence > dayLimit) {
                push('email_value_day', 'Email daily value',
                    `${money(val + input.orderValuePence)} > ${money(dayLimit)} limit`);
            }
        }

        // 5b. Identity fan-out — many distinct emails ordering from one IP
        //     inside 24h is the classic card-testing pattern.
        if (input.ip) {
            const [fanRow] = await this.db.query(
                `SELECT COUNT(DISTINCT LOWER(c.\`emailAddress\`)) AS n
                 FROM \`order\` o JOIN customer c ON c.id = o.\`customerId\`
                 WHERE o.\`customFieldsIp\` = ? AND o.\`orderPlacedAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
                [input.ip],
            );
            const fan = Number(fanRow?.n || 0);
            if (fan >= 3) {
                push('identity_fanout', 'Identity fan-out', `${fan} different customer emails from this IP in 24h`);
            }
        }

        // 5c. IP intelligence — VPN/proxy/hosting + geo vs billing country.
        //     Cached 30 days in fraud_ip_intel; lookups fail open.
        if (input.ip && intelP) {
            const intel = await intelP;
            if (intel.resolved) {
                if (cfg.blockVpnProxy && intel.isVpnOrProxy) {
                    push('vpn_proxy', 'VPN / proxy IP', input.ip);
                }
                if (cfg.blockVpnProxy && intel.isHosting && !intel.isVpnOrProxy) {
                    push('hosting_ip', 'Datacentre / hosting IP', input.ip);
                }
                if (intel.countryCode && input.countryCode
                    && intel.countryCode.toUpperCase() !== input.countryCode.toUpperCase()) {
                    push('geo_mismatch', 'IP / billing country mismatch',
                        `IP in ${intel.countryCode}, billing ${input.countryCode.toUpperCase()}`);
                }
            }
        }

        // 5d. Email deliverability + shape.
        if (norm) {
            const hasMx = mxP ? await mxP : null;
            if (hasMx === false) {
                push('email_no_mx', 'Email domain has no MX records', `${norm.domain} cannot receive mail`);
            }
            if (looksGibberish(norm.email.split('@')[0])) {
                push('gibberish_email', 'Gibberish email local part', norm.email);
            }
        }

        // 5e. Billing vs shipping country (both present and different).
        if (input.countryCode && input.shippingCountryCode
            && input.countryCode.toUpperCase() !== input.shippingCountryCode.toUpperCase()) {
            push('country_mismatch', 'Billing / shipping country differ',
                `${input.countryCode.toUpperCase()} vs ${input.shippingCountryCode.toUpperCase()}`);
        }

        // 5f. Billing vs shipping postcode (same country, both typed,
        //     different). Weak alone — gifts, offices — but it compounds.
        const sameCountry = !input.countryCode || !input.shippingCountryCode
            || input.countryCode.toUpperCase() === input.shippingCountryCode.toUpperCase();
        if (sameCountry && postcodesDiffer(input.billingPostalCode, input.shippingPostalCode)) {
            push('postcode_mismatch', 'Billing / shipping postcode differ',
                `${String(input.billingPostalCode).trim().toUpperCase()} vs ${String(input.shippingPostalCode).trim().toUpperCase()}`);
        }

        // 5g. Card AVS — the issuer's own verdict on the billing address.
        //     Only an explicit FAIL scores; unavailable/unchecked is silent.
        if (input.avs) {
            if (input.avs.postalCode === 'fail') {
                push('avs_postcode_fail', 'Card AVS: postcode mismatch', describeAvs('postalCode', input.avs));
            }
            if (input.avs.line1 === 'fail') {
                push('avs_address_fail', 'Card AVS: street address mismatch', describeAvs('line1', input.avs));
            }
            // 5h. Stripe Radar — the gateway's own ML verdict on the charge.
            //     'normal' / 'not_assessed' are silent.
            if (input.avs.riskLevel === 'highest') {
                push('radar_risk_highest', 'Stripe Radar: highest risk', describeRadar(input.avs));
            } else if (input.avs.riskLevel === 'elevated') {
                push('radar_risk_elevated', 'Stripe Radar: elevated risk', describeRadar(input.avs));
            }
            // 5i. 3-D Secure ran and the cardholder failed to authenticate —
            //     no liability shift. Gated by the channel's 3DS rule.
            if (cfg.enforce3dSecure !== false && threeDsFailed(input.avs)) {
                push('three_ds_failed', '3-D Secure failed', describeThreeDs(input.avs));
            }
        }

        // 5j. Card security code — the issuer's verdict; only an explicit FAIL scores.
        // 5k. Card issued in another country than the billing address.
        if (input.avs) {
            if (input.avs.cvc === 'fail') {
                push('cvc_fail', 'Card CVC check failed', describeCvc(input.avs));
            }
            if (input.avs.cardCountry && input.countryCode
                && input.avs.cardCountry.toUpperCase() !== input.countryCode.toUpperCase()) {
                push('card_country_mismatch', 'Card country differs from billing country', describeCardCountry(input.avs, input.countryCode));
            }
        }

        // 6. Order value.
        const valueLimit = limit(cfg.maxOrderValuePence);
        if (input.orderValuePence > valueLimit) {
            push('order_value', 'High order value',
                `${money(input.orderValuePence)} > ${money(valueLimit)} limit`);
        }

        // 7. Customer history — positive trust for a track record, caution
        //    for a high-value first order. Counted by canonical email so the
        //    credit survives plus-tag variations, and simulate can override
        //    via isReturningCustomer.
        //    An anonymous pre-check knows nothing about history (-1): neither
        //    the trust credit nor the first-order caution, which would tell
        //    a customer's address from a stranger's.
        let settledCount = 0;
        if (pub) {
            settledCount = -1;
        } else if (input.isReturningCustomer !== undefined) {
            settledCount = input.isReturningCustomer ? 3 : 0;
        } else if (norm) {
            const like = norm.canonical === norm.email ? [norm.email] : [norm.email, norm.canonical];
            const [histRow] = await this.db.query(
                `SELECT COUNT(*) AS n FROM \`order\` o JOIN customer c ON c.id = o.\`customerId\`
                 WHERE c.\`emailAddress\` IN (${like.map(() => '?').join(',')})
                   AND o.state IN ('PaymentSettled', 'Delivered')${input.orderId ? ' AND o.id <> ?' : ''}`,
                input.orderId ? [...like, input.orderId] : like,
            );
            settledCount = Number(histRow?.n || 0);
        }
        if (settledCount >= 3) {
            push('returning_customer_3plus', 'Trusted returning customer', `${settledCount} settled orders`);
        } else if (settledCount >= 1) {
            push('returning_customer_2', 'Returning customer', `${settledCount} settled order(s)`);
        } else if (settledCount === 0 && input.orderValuePence > limit(cfg.requireEmailVerificationAbovePence)) {
            push('new_customer_high_value', 'First order, high value',
                `first order at ${money(input.orderValuePence)}`);
        }

        // 8. High-risk countries.
        if (cfg.blockHighRiskCountries && input.countryCode && cfg.highRiskCountries) {
            const list = cfg.highRiskCountries.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
            if (list.includes(input.countryCode.toUpperCase())) {
                push('high_risk_country', 'High-risk country', input.countryCode.toUpperCase());
            }
        }

        // 9. Failed payments from this IP — Vendure Payment rows that ended
        //    Declined/Error/Cancelled, plus (when the checkout-guard plugin
        //    is installed) gateway failures and client-side declines it
        //    recorded before any Payment row existed. An address that reached
        //    the limit stays in its cooldown for cooldownMinutesAfterFailedPayment
        //    after its latest failure, and keeps the signal for that long.
        if (input.ip) {
            const fp = await this.failedPaymentState(input.ip, cfg);
            if (fp.hour >= cfg.maxFailedPaymentsPerIpPerHour && cfg.maxFailedPaymentsPerIpPerHour > 0) {
                const via = fp.guard ? ` (${fp.hour - fp.guard} payment records + ${fp.guard} gateway/client declines)` : '';
                push('failed_payments', 'Failed payments', `${fp.hour} failed payments from IP in the last hour${via}`);
            } else if (fp.coolingDown) {
                push('failed_payments', 'Failed payments', `${fp.window} failed payments from IP; in the ${cfg.cooldownMinutesAfterFailedPayment}-minute cooldown after the latest`);
            }
        }

        // 10. Host-supplied signals (extraSignals option). A throw is ignored.
        if (this.options.extraSignals) {
            try {
                const extra = await this.options.extraSignals({ ...input }, cfg);
                for (const sig of Array.isArray(extra) ? extra : []) {
                    if (!sig || typeof sig.key !== 'string' || !sig.key) continue;
                    const pts = cfg.signalWeights?.[sig.key] ?? Number(sig.points);
                    if (!Number.isFinite(pts) || pts === 0) continue;
                    signals.push({ key: sig.key.slice(0, 64), label: String(sig.label || sig.key).slice(0, 120), points: Math.round(pts), detail: String(sig.detail || '').slice(0, 500) });
                }
            } catch (e: any) {
                Logger.warn(`extraSignals threw: ${e?.message || e}`, loggerCtx);
            }
        }

        const score = Math.max(0, Math.min(signals.reduce((s, x) => s + x.points, 0), 100));
        let level: RiskLevel = 'low';
        if (score >= cfg.blockThreshold) level = 'blocked';
        else if (score >= cfg.reviewThreshold) level = 'review';
        else if (score >= Math.floor(cfg.reviewThreshold / 2)) level = 'medium';

        // Enforce is premium. Without a licence or the evaluation it works as
        // the free Hold mode: block-level orders are still refused before the
        // charge, never weaker than what the free tier offers.
        let effectiveMode = cfg.mode;
        if (effectiveMode === 'enforce' && !premiumActive()) effectiveMode = 'hold';

        let action: FraudAssessment['action'] = 'allow';
        if (level === 'review' || level === 'blocked') {
            action = protectionOff ? 'shadow'
                : effectiveMode === 'enforce' ? (level === 'blocked' ? 'block' : 'review')
                : effectiveMode === 'hold' ? 'hold' : 'flag';
        }

        return { score, level, signals, allowlisted: false, action, mode: effectiveMode, protectionActive: !protectionOff };
    }

    /**
     * Work out the card checks (issuer AVS verdicts, Stripe Radar risk
     * level, 3-D Secure outcome) for a placed order. Order of trust:
     *   1. host `avsResolver` option (any gateway),
     *   2. `Payment.metadata` on a settled/authorised payment,
     *   3. Stripe: fetch the PaymentIntent (expand latest_charge) with the
     *      payment method's own API key — only when the channel's
     *      `avsLookup` is on. One GET yields AVS, Radar and 3DS together.
     * Never throws; unknown → null → no signal.
     */
    async resolveAvsForOrder(ctx: RequestContext, order: Order, cfg?: FraudChannelConfig): Promise<CardChecks | null> {
        try {
            let payments: Payment[] = Array.isArray(order.payments) && order.payments.length ? order.payments : [];
            if (!payments.length) {
                payments = await this.connection.getRepository(ctx, Payment).find({
                    where: { order: { id: order.id } as any },
                    order: { createdAt: 'DESC' } as any,
                }).catch(() => [] as Payment[]);
            }
            const live = payments.filter(p => ['Settled', 'Authorized'].includes(p.state));
            const candidates = live.length ? live : payments;

            if (this.options.avsResolver) {
                try {
                    const r = await this.options.avsResolver({ ...order, payments: candidates } as any, ctx);
                    if (r && (r.postalCode || r.line1 || r.riskLevel || r.cvc || r.cardCountry || r.threeDsAuthenticated !== undefined)) return r;
                } catch (e: any) {
                    Logger.warn(`avsResolver threw for ${order.code}: ${e.message}`, loggerCtx);
                }
            }

            for (const p of candidates) {
                const fromMeta = avsFromMetadata(p.metadata);
                if (fromMeta) return fromMeta;
            }

            const lookup = cfg ? cfg.avsLookup !== false : (await this.getConfig(Number(ctx.channelId || 1))).avsLookup !== false;
            if (!lookup) return null;
            for (const p of candidates) {
                const piId = p.transactionId || (p.metadata as any)?.paymentIntentId;
                if (!piId || !/^pi_/.test(String(piId))) continue;
                // Payment-method codes are per channel: pick the one assigned
                // to this order's channel so a multi-channel host with two
                // Stripe accounts uses the right key.
                const methods = await this.connection.getRepository(ctx, PaymentMethod)
                    .find({ where: { code: p.method }, relations: ['channels'] })
                    .catch(() => [] as PaymentMethod[]);
                const channelId = String(ctx.channelId ?? '');
                const method = methods.find(m => (m.channels || []).some(ch => String(ch.id) === channelId))
                    ?? (methods.length === 1 ? methods[0] : undefined);
                if (!method || method.handler?.code !== 'stripe') continue;
                const apiKey = method.handler.args?.find(a => a.name === 'apiKey')?.value;
                if (!apiKey) continue;
                const r = await fetchStripeCardChecks(String(apiKey), String(piId), {
                    log: msg => Logger.warn(`Card-check lookup for ${order.code}: ${msg}`, loggerCtx),
                });
                if (r) return r;
                Logger.verbose(`No card checks on ${piId} for ${order.code} (non-card payment, or the charge carries no AVS / Radar / 3DS data)`, loggerCtx);
            }
        } catch (e: any) {
            Logger.warn(`AVS resolution failed for ${order.code}: ${e.message}`, loggerCtx);
        }
        return null;
    }

    private async isAllowlisted(email?: string, domain?: string, ip?: string): Promise<boolean> {
        if (email || domain) {
            const wl = await this.db.query(
                `SELECT id FROM fraud_whitelist
                 WHERE (type = 'email' AND value = ?) OR (type = 'email_domain' AND value = ?) LIMIT 1`,
                [email || '', domain || ''],
            ).catch(() => []);
            if (wl.length) return true;
        }
        if (ip) {
            const wl = await this.db.query(
                `SELECT id FROM fraud_whitelist WHERE type = 'ip' AND value = ? LIMIT 1`, [ip],
            ).catch(() => []);
            if (wl.length) return true;
            // Allowlisted ranges (IPv4 or IPv6 CIDR), narrowed in SQL the same way as blocklist ranges.
            const isV6 = ip.includes(':');
            const ranges = await this.db.query(
                isV6
                    ? `SELECT value FROM fraud_whitelist WHERE type = 'ip_range' AND value LIKE '%:%' LIMIT 2000`
                    : `SELECT value FROM fraud_whitelist WHERE type = 'ip_range' AND (value LIKE ? OR value LIKE '0.%' OR value LIKE '::ffff:%') LIMIT 2000`,
                isV6 ? [] : [`${ip.split('.')[0]}.%`],
            ).catch(() => []);
            if (ranges.some((r: any) => ipInCidr(ip, r.value))) return true;
        }
        return false;
    }

    /** Everything we know about one order, for the admin order-detail
     *  panel: latest assessments (every order gets one) + the review
     *  case if the order was held/blocked. */
    async orderAssessment(orderId: number): Promise<any> {
        const assessments = await this.db.query(
            `SELECT riskScore, riskLevel, reasons, action, signals, createdAt
             FROM fraud_log WHERE orderId = ? ORDER BY createdAt DESC LIMIT 5`, [orderId]).catch(() => []);
        const [caseRow] = await this.db.query(
            `SELECT status, riskLevel, riskScore, reasons, createdAt
             FROM fraud_blocked_orders WHERE orderId = ? ORDER BY id DESC LIMIT 1`, [orderId]).catch(() => []);
        const latest = assessments[0] || null;
        let signals: any[] = [];
        try { signals = latest?.signals ? JSON.parse(latest.signals) : []; } catch { /* legacy rows */ }
        return {
            assessed: !!latest,
            score: latest ? Number(latest.riskScore) : null,
            level: latest?.riskLevel || null,
            action: latest?.action || null,
            assessedAt: latest?.createdAt || null,
            signals,
            reasons: latest?.reasons || '',
            case: caseRow || null,
        };
    }

    // ── Logging + cases ────────────────────────────────────────────────
    /** `action` overrides the logged action (`refused`, `unpaid`). */
    async logAssessment(input: AssessInput, a: FraudAssessment, action?: string): Promise<void> {
        await this.db.query(
            `INSERT INTO fraud_log (channelId, orderId, orderCode, ip, email, riskScore, riskLevel, reasons, action, signals, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [
                input.channelId, input.orderId || null, input.orderCode || null,
                input.ip || '', input.email || '', a.score, a.level,
                a.signals.map(s => `${s.label}: ${s.detail}`).join('; ') || (a.allowlisted ? 'allowlisted' : ''),
                action || a.action, JSON.stringify(a.signals),
            ],
        );
    }

    async createCase(input: AssessInput, a: FraudAssessment): Promise<number> {
        if (input.orderId) {
            const [open] = await this.db.query(
                `SELECT id FROM fraud_blocked_orders WHERE orderId = ? AND status = 'pending' LIMIT 1`, [Number(input.orderId)],
            ).catch(() => []);
            if (open?.id) return Number(open.id);
        }
        const res = await this.db.query(
            `INSERT INTO fraud_blocked_orders (orderId, orderCode, channelId, ip, email, riskScore, riskLevel, reasons, signals, status, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NOW())`,
            [
                input.orderId || null, input.orderCode || null, input.channelId,
                input.ip || '', input.email || '', a.score, a.level,
                a.signals.map(s => `${s.label}: ${s.detail}`).join('; '),
                JSON.stringify(a.signals),
            ],
            { needInsertId: true },
        );
        this.publish(new FraudCaseOpenedEvent(Number(res.insertId), this.subjectOf(input), a));
        return res.insertId;
    }

    /** Order ids with a pending review case — hosts use this to gate
     *  fulfilment (e.g. licence-key release). */
    async pendingOrderIds(): Promise<number[]> {
        // A channel with "Hold fulfilment" off keeps its cases in the queue but does not hold the orders.
        const rows = await this.db.query(
            `SELECT bo.orderId FROM fraud_blocked_orders bo LEFT JOIN fraud_config fc ON fc.channelId = bo.channelId
             WHERE bo.status = 'pending' AND bo.orderId IS NOT NULL AND (fc.holdFulfilment IS NULL OR fc.holdFulfilment <> 0)`,
        ).catch(() => []);
        return rows.map((r: any) => Number(r.orderId));
    }

    /** Order ids with a review case that is pending OR was rejected —
     *  neither must ever be fulfilled. Hosts that gate on
     *  `pendingOrderIds()` alone release a rejected order the moment the
     *  case closes; use this set instead. */
    async heldOrderIds(): Promise<number[]> {
        // Rejected is never fulfilled; pending holds unless the channel's "Hold fulfilment" is off.
        const rows = await this.db.query(
            `SELECT bo.orderId FROM fraud_blocked_orders bo LEFT JOIN fraud_config fc ON fc.channelId = bo.channelId
             WHERE bo.orderId IS NOT NULL
               AND (bo.status = 'rejected' OR (bo.status = 'pending' AND (fc.holdFulfilment IS NULL OR fc.holdFulfilment <> 0)))`,
        ).catch(() => []);
        return Array.from(new Set<number>(rows.map((r: any) => Number(r.orderId))));
    }

    /**
     * The fulfilment verdict for one order (HTTP gate and host code):
     * releasable once the placed order has been assessed and no case holds
     * it (pending with "Hold fulfilment" on, or rejected).
     */
    async fulfilmentGate(orderId: number): Promise<{ orderId: number; assessed: boolean; held: boolean; caseStatus: string | null; releasable: boolean }> {
        const assessed = await this.isAssessed(orderId);
        const [c] = await this.db.query(
            `SELECT bo.status, fc.holdFulfilment FROM fraud_blocked_orders bo LEFT JOIN fraud_config fc ON fc.channelId = bo.channelId
             WHERE bo.orderId = ? ORDER BY bo.id DESC LIMIT 1`, [orderId],
        ).catch(() => []);
        const status: string | null = c?.status || null;
        const holdOn = c ? (c.holdFulfilment == null || Number(c.holdFulfilment) !== 0) : true;
        const held = status === 'rejected' || (status === 'pending' && holdOn);
        return { orderId, assessed, held, caseStatus: status, releasable: assessed && !held };
    }

    /** Latest risk per order for the admin orders-list column (one query, at most 100 ids). */
    async orderRisk(orderIds: number[]): Promise<Record<string, { score: number; level: string; action: string; caseStatus: string | null }>> {
        const ids = Array.from(new Set(orderIds.map(Number).filter(n => Number.isInteger(n) && n > 0))).slice(0, 100);
        if (!ids.length) return {};
        const ph = ids.map(() => '?').join(',');
        const rows = await this.db.query(
            `SELECT l.orderId, l.riskScore, l.riskLevel, l.action FROM fraud_log l
             JOIN (SELECT orderId, MAX(id) AS maxId FROM fraud_log
                   WHERE orderId IN (${ph}) AND action IN ('allow', 'flag', 'hold', 'review', 'block', 'shadow', 'refused', 'unpaid')
                   GROUP BY orderId) m ON m.maxId = l.id`,
            ids,
        ).catch(() => []);
        const cases = await this.db.query(
            `SELECT orderId, status FROM fraud_blocked_orders WHERE orderId IN (${ph}) ORDER BY id`, ids,
        ).catch(() => []);
        const out: Record<string, { score: number; level: string; action: string; caseStatus: string | null }> = {};
        for (const r of rows) out[String(r.orderId)] = { score: Number(r.riskScore), level: r.riskLevel, action: r.action, caseStatus: null };
        for (const c of cases) if (out[String(c.orderId)]) out[String(c.orderId)].caseStatus = c.status;
        return out;
    }

    /**
     * True once the order guard has scored this order (a `fraud_log` row
     * exists for it). The guard runs asynchronously after
     * `OrderPlacedEvent`, so a fulfilment path that fires on the same
     * event — or a cron that runs seconds later — can see an order that
     * has not been assessed yet and therefore has no case to hold it.
     * Gate on `isAssessed(orderId) && !pending` to close that race.
     * Orders placed while the channel was `off` are still logged (shadow
     * assessment), so this is true for every placed order once the guard
     * has seen it.
     */
    async isAssessed(orderId: ID | number): Promise<boolean> {
        const rows = await this.db.query(
            `SELECT 1 AS present FROM fraud_log WHERE orderId = ? AND action NOT IN ('refused', 'unpaid') LIMIT 1`, [Number(orderId)],
        ).catch(() => []);
        return rows.length > 0;
    }

    /** Batch form of `isAssessed` for crons: the subset of `orderIds`
     *  that have an assessment row. */
    async assessedOrderIds(orderIds: Array<ID | number>): Promise<number[]> {
        const ids = Array.from(new Set(orderIds.map(id => Number(id)).filter(n => Number.isFinite(n))));
        if (!ids.length) return [];
        const rows = await this.db.query(
            `SELECT DISTINCT orderId FROM fraud_log WHERE orderId IN (${ids.map(() => '?').join(',')}) AND action NOT IN ('refused', 'unpaid')`, ids,
        ).catch(() => []);
        return rows.map((r: any) => Number(r.orderId));
    }

    /**
     * Review-queue listing. `signal` narrows to cases where a signal key
     * with that prefix fired — 'avs' = the card issuer's AVS verdict — by
     * matching the stored signal JSON, so no schema change is needed.
     */
    async listCases(status?: string, signal?: string, take = 100): Promise<any[]> {
        const clauses: string[] = [];
        const params: any[] = [];
        if (status) { clauses.push('bo.status = ?'); params.push(status); }
        const prefix = (signal || '').replace(/[^a-z0-9_]/gi, '');
        if (prefix) { clauses.push('bo.signals LIKE ?'); params.push(`%"key":"${prefix}%`); }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        return this.db.query(
            `SELECT bo.*, o.code AS liveOrderCode, o.state AS orderState, o.\`subTotalWithTax\` AS subTotalWithTax,
                    c.\`firstName\` AS firstName, c.\`lastName\` AS lastName, c.\`emailAddress\` AS emailAddress
             FROM fraud_blocked_orders bo
             LEFT JOIN \`order\` o ON o.id = bo.orderId
             LEFT JOIN customer c ON c.id = o.\`customerId\`
             ${where} ORDER BY bo.createdAt DESC LIMIT ${Math.min(take, 500)}`,
            params,
        ).catch(() => []);
    }

    /**
     * Close a review case. `rejected` also cancels the order through
     * Vendure (`OrderService.cancelOrder`, so the state machine, history
     * and every `OrderStateTransitionEvent` subscriber see it), voids
     * Authorized payments (card holds, bank transfers) and — unless
     * `refundOnReject` / `opts.refund` is false — refunds every settled
     * payment in full via the handler's `createRefund`. The order is also
     * marked inactive, as before. Vendure failures never block the case
     * decision: they are reported in `warnings` and logged.
     */
    async resolveCase(
        id: number,
        decision: 'approved' | 'rejected',
        notes?: string,
        opts: { cancel?: boolean; refund?: boolean; capture?: boolean; auto?: boolean } = {},
    ): Promise<ResolveCaseResult> {
        const rows = await this.db.query(`SELECT * FROM fraud_blocked_orders WHERE id = ?`, [id]);
        if (!rows.length) return { ok: false, message: 'Case not found' };
        const c = rows[0];
        if (c.status !== 'pending') return { ok: false, message: `Already ${c.status}` };
        // Claim the decision atomically: of two concurrent decisions (two admins,
        // or the auto-release cron against a reject) only one may cancel, refund
        // or release the order.
        const claim = await this.db.query(
            `UPDATE fraud_blocked_orders SET status = ?, reviewedAt = NOW(), reviewNotes = ? WHERE id = ? AND status = 'pending'`,
            [decision, notes || null, id],
            { needAffected: true },
        );
        if (Number(claim?.affectedRows ?? 0) < 1) {
            const [now] = await this.db.query(`SELECT status FROM fraud_blocked_orders WHERE id = ?`, [id]).catch(() => []);
            return { ok: false, message: `Already ${now?.status || 'decided'}` };
        }
        const result: ResolveCaseResult = { ok: true, message: `Case ${decision}`, caseRow: c };
        if (decision === 'approved' && c.orderId) {
            // Premium: approving captures what the hold left authorised. Without premium the
            // approval still releases the order and says what is left to settle by hand.
            const wantCapture = opts.capture ?? this.options.captureOnApprove ?? true;
            if (wantCapture) {
                const outcome = await this.captureApprovedOrder(Number(c.orderId), Number(c.channelId), premiumActive());
                if (outcome.captured.length) result.captured = outcome.captured;
                if (outcome.warnings.length) result.warnings = outcome.warnings;
            }
        }
        if (decision === 'rejected' && c.orderId) {
            const cancel = opts.cancel ?? this.options.cancelOnReject ?? true;
            const refund = opts.refund ?? this.options.refundOnReject ?? true;
            if (cancel) {
                const outcome = await this.cancelRejectedOrder(Number(c.orderId), Number(c.channelId), refund,
                    notes ? `Rejected by fraud review: ${notes}` : 'Rejected by fraud review');
                result.cancelled = outcome.cancelled;
                result.orderState = outcome.orderState;
                result.refunds = outcome.refunds;
                result.warnings = outcome.warnings;
            }
            await this.db.query(`UPDATE \`order\` SET active = FALSE WHERE id = ? AND active IS TRUE`, [c.orderId]);
        }
        await this.db.query(
            `INSERT INTO fraud_log (channelId, orderId, orderCode, ip, email, riskScore, riskLevel, reasons, action, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [c.channelId, c.orderId, c.orderCode, c.ip, c.email, c.riskScore, decision,
                this.describeResolution(decision, notes, result), decision],
        );
        this.publish(new FraudCaseResolvedEvent(Number(id), decision, c.orderId ? Number(c.orderId) : null, c.orderCode || null, {
            captured: result.captured, cancelled: result.cancelled, refunds: result.refunds, warnings: result.warnings, auto: !!opts.auto,
        }));
        return result;
    }

    /**
     * Settle the order's Authorized payments after an approval (a manual-
     * capture card hold, for example). `premium` false: nothing is captured;
     * each authorised payment is reported as a warning instead.
     */
    private async captureApprovedOrder(orderId: number, channelId: number, premium: boolean): Promise<{ captured: number[]; warnings: string[] }> {
        const captured: number[] = [];
        const warnings: string[] = [];
        try {
            const ctx = await this.adminContextForOrder(orderId, channelId);
            const order = await this.orderService.findOne(ctx, orderId, ['payments']);
            const authorised = (order?.payments || []).filter(p => p.state === 'Authorized');
            for (const p of authorised) {
                if (!premium) {
                    warnings.push(`payment #${p.id} is still authorised: settle it from the order page (capture on approve needs a licence)`);
                    continue;
                }
                const r: any = await this.orderService.settlePayment(ctx, p.id);
                if (r && r.errorCode) warnings.push(`capture payment #${p.id}: ${r.message || r.errorCode}`);
                else captured.push(Number(p.id));
            }
        } catch (e: any) {
            warnings.push(`capture threw: ${e?.message || e}`);
        }
        for (const w of warnings) Logger.warn(`Fraud approve for order #${orderId}: ${w}`, loggerCtx);
        return { captured, warnings };
    }

    private describeResolution(decision: string, notes: string | undefined, r: ResolveCaseResult): string {
        const parts = [notes || `${decision} by admin`];
        for (const id of r.captured || []) parts.push(`payment #${id} captured`);
        if (r.cancelled) parts.push('order cancelled');
        for (const rf of r.refunds || []) parts.push(`refunded ${(rf.amount / 100).toFixed(2)} on payment #${rf.paymentId}`);
        for (const w of r.warnings || []) parts.push(`warning: ${w}`);
        return parts.join('; ');
    }

    /** An admin RequestContext bound to the channel the order lives in,
     *  so `OrderService.findOne` and friends can see it. */
    private async adminContextForOrder(orderId: number, preferredChannelId?: number): Promise<RequestContext> {
        let token: string | undefined;
        const rows = await this.db.query(
            `SELECT c.id, c.token FROM channel c JOIN order_channels_channel oc ON oc.\`channelId\` = c.id WHERE oc.\`orderId\` = ?`,
            [orderId],
        ).catch(() => []);
        if (rows.length) {
            const preferred = preferredChannelId ? rows.find((r: any) => Number(r.id) === Number(preferredChannelId)) : null;
            token = (preferred || rows[0]).token;
        }
        if (!token && preferredChannelId) {
            const [ch] = await this.db.query(`SELECT token FROM channel WHERE id = ?`, [preferredChannelId]).catch(() => []);
            token = ch?.token;
        }
        return this.requestContextService.create({ apiType: 'admin', channelOrToken: token });
    }

    /**
     * Cancel (and optionally refund) an order that failed fraud review.
     * Order of operations: void Authorized payments first (holds must not
     * capture), refund Settled payments (only valid while the order is
     * in a paid state, so before the cancel), then cancel the order.
     */
    private async cancelRejectedOrder(orderId: number, channelId: number, refund: boolean, reason: string): Promise<{
        cancelled: boolean; orderState?: string; refunds: Array<{ paymentId: number; amount: number }>; warnings: string[];
    }> {
        const refunds: Array<{ paymentId: number; amount: number }> = [];
        const warnings: string[] = [];
        let cancelled = false;
        let orderState: string | undefined;
        try {
            const ctx = await this.adminContextForOrder(orderId, channelId);
            const order = await this.orderService.findOne(ctx, orderId, ['payments', 'payments.refunds', 'lines']);
            if (!order) {
                warnings.push(`order #${orderId} not found in channel`);
                return { cancelled, orderState, refunds, warnings };
            }
            orderState = order.state;
            if (order.state === 'Cancelled') {
                return { cancelled: true, orderState, refunds, warnings };
            }

            for (const p of order.payments || []) {
                if (p.state !== 'Authorized') continue;
                const r: any = await this.orderService.cancelPayment(ctx, p.id);
                if (r && r.errorCode) warnings.push(`void payment #${p.id}: ${r.message || r.errorCode}`);
            }

            const refundable = order.state !== 'AddingItems' && order.state !== 'ArrangingPayment' && order.state !== 'PaymentAuthorized';
            if (refund && refundable) {
                for (const p of order.payments || []) {
                    if (p.state !== 'Settled') continue;
                    const already = (p.refunds || [])
                        .filter(rf => rf.state !== 'Failed')
                        .reduce((n, rf) => n + Number(rf.total || 0), 0);
                    const amount = Number(p.amount) - already;
                    if (amount <= 0) continue;
                    // `amount` is the v2.2+ way to refund; `lines` / `shipping` /
                    // `adjustment` are still written to the Refund row, so they
                    // must be present (0) or strict-mode MySQL rejects the insert.
                    const r: any = await this.orderService.refundOrder(ctx, {
                        paymentId: p.id, amount, lines: [], shipping: 0, adjustment: 0, reason,
                    });
                    if (r && r.errorCode) warnings.push(`refund payment #${p.id}: ${r.message || r.errorCode}`);
                    else refunds.push({ paymentId: Number(p.id), amount });
                }
            } else if (refund && !refundable && (order.payments || []).some(p => p.state === 'Settled')) {
                warnings.push(`order in state ${order.state} cannot be refunded`);
            }

            const cancelResult: any = await this.orderService.cancelOrder(ctx, { orderId, reason });
            if (cancelResult && cancelResult.errorCode) {
                warnings.push(`cancel: ${cancelResult.message || cancelResult.errorCode}`);
            } else {
                cancelled = true;
                orderState = cancelResult?.state || 'Cancelled';
            }
        } catch (e: any) {
            warnings.push(`cancel/refund threw: ${e?.message || e}`);
        }
        for (const w of warnings) Logger.warn(`Fraud reject for order #${orderId}: ${w}`, loggerCtx);
        return { cancelled, orderState, refunds, warnings };
    }

    /**
     * Failed-payment rows recorded by @huloglobal/vendure-plugin-checkout-guard
     * (`checkout_guard_payment_event`, kinds `failed` = gateway declined
     * before a Vendure Payment existed, `client_declined` = the storefront
     * reported a decline). Zero when that plugin is not installed; the
     * table check is cached so an absent table costs one metadata query
     * every ten minutes.
     */
    async countCheckoutGuardFailures(ip: string, windowMinutes = 60): Promise<number> {
        if (!ip || !(await this.checkoutGuardTableExists())) return 0;
        const mins = Math.max(1, Math.min(Math.floor(windowMinutes), 24 * 60));
        const [row] = await this.db.query(
            `SELECT COUNT(*) AS cnt FROM checkout_guard_payment_event
             WHERE ip = ? AND kind IN ('failed', 'client_declined')
               AND createdAt > DATE_SUB(NOW(), INTERVAL ${mins} MINUTE)`,
            [ip],
        ).catch(() => [{ cnt: 0 }]);
        return Number(row?.cnt || 0);
    }

    private checkoutGuardTable: { exists: boolean; checkedAt: number } | null = null;

    private async checkoutGuardTableExists(): Promise<boolean> {
        const now = Date.now();
        if (this.checkoutGuardTable && (this.checkoutGuardTable.exists || now - this.checkoutGuardTable.checkedAt < 10 * 60_000)) {
            return this.checkoutGuardTable.exists;
        }
        let exists = false;
        try {
            const schemaExpr = this.db.dialect === 'postgres' ? 'current_schema()' : 'DATABASE()';
            const rows = await this.db.query(
                `SELECT 1 AS present FROM information_schema.tables
                 WHERE table_schema = ${schemaExpr} AND table_name = 'checkout_guard_payment_event' LIMIT 1`,
            );
            exists = Array.isArray(rows) && rows.length > 0;
        } catch {
            exists = false;
        }
        this.checkoutGuardTable = { exists, checkedAt: now };
        return exists;
    }

    // ── Stats for the Overview tab ─────────────────────────────────────
    async stats(days = 7): Promise<any> {
        const d = Math.max(1, Math.min(Number(days) || 7, 90));
        return this.cached(`stats:${d}`, 30_000, () => this.computeStats(d));
    }

    private async computeStats(d: number): Promise<any> {
        const [totals] = await this.db.query(
            `SELECT COUNT(*) AS assessed,
                    SUM(CASE WHEN riskLevel IN ('review','blocked') THEN 1 ELSE 0 END) AS flagged,
                    SUM(CASE WHEN action = 'review' THEN 1 ELSE 0 END) AS held,
                    SUM(CASE WHEN action = 'block' THEN 1 ELSE 0 END) AS blocked
             FROM fraud_log WHERE createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)
               AND action IN ('allow','flag','review','block')`,
            [d],
        );
        const daily = await this.db.query(
            `SELECT DATE(createdAt) AS day, COUNT(*) AS assessed,
                    SUM(CASE WHEN riskLevel IN ('review','blocked') THEN 1 ELSE 0 END) AS flagged
             FROM fraud_log WHERE createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)
               AND action IN ('allow','flag','review','block')
             GROUP BY DATE(createdAt) ORDER BY day`,
            [d],
        );
        const topSignals = await this.db.query(
            `SELECT riskLevel, COUNT(*) AS n FROM fraud_log
             WHERE createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)
               AND action IN ('allow','flag','review','block')
             GROUP BY riskLevel ORDER BY n DESC`,
            [d],
        );
        const [pending] = await this.db.query(
            `SELECT COUNT(*) AS n FROM fraud_blocked_orders WHERE status = 'pending'`,
        );
        const [refused] = await this.db.query(
            `SELECT COUNT(*) AS n FROM fraud_log WHERE action = 'refused' AND createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)`, [d],
        ).catch(() => [{ n: 0 }]);
        const [orders24] = await this.db.query(
            `SELECT COUNT(*) AS totalOrders, COUNT(DISTINCT \`customFieldsIp\`) AS uniqueIps,
                    COALESCE(SUM(\`subTotalWithTax\`), 0) AS totalValue
             FROM \`order\` WHERE \`orderPlacedAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
        );
        const [failed24] = await this.db.query(
            `SELECT COUNT(*) AS n FROM payment WHERE state IN ('Declined','Error','Cancelled')
             AND \`createdAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
        );
        const topIps = await this.db.query(
            `SELECT \`customFieldsIp\` AS ip, COUNT(*) AS n FROM \`order\`
             WHERE \`orderPlacedAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR) AND \`customFieldsIp\` IS NOT NULL AND \`customFieldsIp\` <> ''
             GROUP BY \`customFieldsIp\` ORDER BY n DESC LIMIT 8`,
        );
        // Value metrics for the Overview tiles: always the trailing 30 days, whatever `days` the chart uses.
        const now = new Date();
        const last30 = await this.usageStats(new Date(now.getTime() - 30 * 86_400_000), now);
        return {
            totals: totals || {}, daily, byLevel: topSignals,
            pendingCases: Number(pending?.n || 0),
            refused: Number(refused?.n || 0),
            orders24: orders24 || {}, failedPayments24: Number(failed24?.n || 0),
            topIps,
            intercepted30: { held: last30.ordersHeld, blocked: last30.ordersBlocked, riskyValuePence: last30.riskyValuePence },
        };
    }

    /** Activity log. `signal` narrows to rows where a signal key with that
     *  prefix fired ('avs' = issuer AVS verdict), same as listCases. */
    async log(filter: { level?: string; action?: string; signal?: string; take?: number }): Promise<any[]> {
        const clauses: string[] = [`action IS NOT NULL`];
        const params: any[] = [];
        if (filter.level) { clauses.push(`riskLevel = ?`); params.push(filter.level); }
        if (filter.action) { clauses.push(`action = ?`); params.push(filter.action); }
        const prefix = (filter.signal || '').replace(/[^a-z0-9_]/gi, '');
        if (prefix) { clauses.push(`signals LIKE ?`); params.push(`%"key":"${prefix}%`); }
        return this.db.query(
            `SELECT * FROM fraud_log WHERE ${clauses.join(' AND ')}
             ORDER BY createdAt DESC LIMIT ${Math.min(Math.max(1, Math.floor(Number(filter.take)) || 100), 500)}`,
            params,
        ).catch(() => []);
    }

    async pruneLog(retentionDays: number): Promise<number> {
        if (!retentionDays || retentionDays <= 0) return 0;
        // Chunked so a big backlog never holds one long lock on a table the hot path reads.
        let removed = 0;
        for (;;) {
            const rows: any[] = await this.db.query(
                `SELECT id FROM fraud_log WHERE createdAt < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY id LIMIT 5000`, [retentionDays]);
            if (!rows.length) return removed;
            const ids = rows.map(r => Number(r.id));
            await this.db.query(`DELETE FROM fraud_log WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
            removed += ids.length;
        }
    }


    // ── Install-wide settings (Settings tab) ─────────────────────────────
    private async ipIntelKey(): Promise<string | null> {
        if (this.options.ipApiKey) return this.options.ipApiKey;
        return this.cached('ipIntelKey', 30_000, () => this.prefs.get('ipIntel.key'));
    }

    async getGeneralSettings(): Promise<GeneralSettings> {
        return this.cached('general', 30_000, async () => {
            const p = await this.prefs.all();
            const key = this.options.ipApiKey || p['ipIntel.key'] || '';
            const saved = p['log.retentionDays'];
            const days = saved != null && saved !== '' && Number.isFinite(Number(saved))
                ? Number(saved) : (this.options.logRetentionDays ?? 180);
            return {
                ipIntelEnabled: p['ipIntel.enabled'] === 'on',
                ipIntelKeySet: !!key,
                ipIntelKeyHint: key ? `…${key.slice(-4)}` : null,
                ipIntelKeyFromOptions: !!this.options.ipApiKey,
                logRetentionDays: Math.max(0, Math.floor(days)),
            };
        });
    }

    /** `ipIntelKey`: a string sets it, null/'' clears it, undefined leaves it. */
    async saveGeneralSettings(patch: { ipIntelEnabled?: boolean; ipIntelKey?: string | null; logRetentionDays?: number | null }): Promise<GeneralSettings> {
        if (typeof patch.ipIntelEnabled === 'boolean') await this.prefs.set('ipIntel.enabled', patch.ipIntelEnabled ? 'on' : 'off');
        if (patch.ipIntelKey !== undefined) {
            const k = String(patch.ipIntelKey ?? '').trim();
            if (k && !/^[A-Za-z0-9_-]{6,128}$/.test(k)) throw new Error('That does not look like an ip-api.com key');
            await this.prefs.set('ipIntel.key', k || null);
        }
        if (patch.logRetentionDays !== undefined) {
            if (patch.logRetentionDays === null) {
                await this.prefs.set('log.retentionDays', null);
            } else {
                const d = Number(patch.logRetentionDays);
                if (!Number.isInteger(d) || d < 0 || d > 3650) throw new Error('Retention must be 0 (keep forever) to 3650 days');
                await this.prefs.set('log.retentionDays', String(d));
            }
        }
        this.forget('general'); this.forget('ipIntelKey');
        return this.getGeneralSettings();
    }

    // ── Velocity helpers ───────────────────────────────────────────────
    /** Orders from this address that were refused before the charge or left
     *  unpaid (they never got orderPlacedAt, so the placed-order counts miss
     *  them), last hour and last 24 h, one per order. */
    private async unplacedAttemptsByIp(ip: string, excludeOrderId?: number): Promise<{ hour: number; day: number }> {
        const params: any[] = [ip];
        let exclude = '';
        if (excludeOrderId) { exclude = ' AND (l.orderId IS NULL OR l.orderId <> ?)'; params.push(excludeOrderId); }
        const [row] = await this.db.query(
            `SELECT COUNT(DISTINCT CASE WHEN l.createdAt > DATE_SUB(NOW(), INTERVAL 1 HOUR) THEN COALESCE(l.orderId, -l.id) END) AS hourCnt,
                    COUNT(DISTINCT COALESCE(l.orderId, -l.id)) AS dayCnt
             FROM fraud_log l LEFT JOIN \`order\` o ON o.id = l.orderId
             WHERE l.ip = ? AND l.action IN ('refused', 'unpaid')
               AND l.createdAt > DATE_SUB(NOW(), INTERVAL 24 HOUR) AND o.\`orderPlacedAt\` IS NULL${exclude}`,
            params,
        ).catch(() => [null]);
        return { hour: Number(row?.hourCnt || 0), day: Number(row?.dayCnt || 0) };
    }

    /**
     * Failed payments from an address: in the last hour, in the last
     * (60 + cooldown) minutes, and whether it is cooling down — it reached
     * maxFailedPaymentsPerIpPerHour and its latest failure is less than
     * cooldownMinutesAfterFailedPayment old. Counts Vendure Payment rows and
     * checkout-guard declines.
     */
    async failedPaymentState(ip: string, cfg: FraudChannelConfig): Promise<{ hour: number; window: number; guard: number; coolingDown: boolean }> {
        const cooldown = Math.max(0, Math.min(Math.floor(Number(cfg.cooldownMinutesAfterFailedPayment) || 0), 24 * 60));
        const windowMins = 60 + cooldown;
        const recentMins = Math.max(1, cooldown);
        const [v] = await this.db.query(
            `SELECT SUM(CASE WHEN p.\`createdAt\` > DATE_SUB(NOW(), INTERVAL 1 HOUR) THEN 1 ELSE 0 END) AS hourCnt,
                    COUNT(*) AS winCnt,
                    SUM(CASE WHEN p.\`createdAt\` > DATE_SUB(NOW(), INTERVAL ? MINUTE) THEN 1 ELSE 0 END) AS recentCnt
             FROM payment p JOIN \`order\` o ON o.id = p.\`orderId\`
             WHERE o.\`customFieldsIp\` = ? AND p.state IN ('Declined', 'Error', 'Cancelled')
               AND p.\`createdAt\` > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
            [recentMins, ip, windowMins],
        ).catch(() => [null]);
        let g: any = null;
        if (await this.checkoutGuardTableExists()) {
            [g] = await this.db.query(
                `SELECT SUM(CASE WHEN createdAt > DATE_SUB(NOW(), INTERVAL 1 HOUR) THEN 1 ELSE 0 END) AS hourCnt,
                        COUNT(*) AS winCnt,
                        SUM(CASE WHEN createdAt > DATE_SUB(NOW(), INTERVAL ? MINUTE) THEN 1 ELSE 0 END) AS recentCnt
                 FROM checkout_guard_payment_event
                 WHERE ip = ? AND kind IN ('failed', 'client_declined') AND createdAt > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
                [recentMins, ip, windowMins],
            ).catch(() => [null]);
        }
        const guard = Number(g?.hourCnt || 0);
        const hour = Number(v?.hourCnt || 0) + guard;
        const window = Number(v?.winCnt || 0) + Number(g?.winCnt || 0);
        const recent = Number(v?.recentCnt || 0) + Number(g?.recentCnt || 0);
        const max = Number(cfg.maxFailedPaymentsPerIpPerHour) || 0;
        const coolingDown = cooldown > 0 && max > 0 && window >= max && recent > 0;
        return { hour, window, guard, coolingDown };
    }

    // ── Misconfigured-proxy detection ───────────────────────────────────
    private proxySeen = new Map<string, { header: string; at: number; clients: Map<string, number> }>();
    private proxyPersistAt = 0;

    /**
     * Called from the storefront requests the plugin sees (the pre-charge
     * check and the public /check). When a peer sends forwarding headers that
     * were ignored — it is not a trusted proxy — the peer and a hash of the
     * client it named are remembered for a week. A peer that forwarded for
     * PROXY_HINT_MIN_CLIENTS different public clients is pointed out on the
     * Overview tab: behind it, every customer is scored with its address.
     */
    noteIgnoredForwarding(req: ClientIpRequest | undefined | null, opts: ClientIpOptions): void {
        try {
            if (!req) return;
            const seen = ignoredForwarding(req, opts);
            if (!seen) return;
            const now = Date.now();
            const p = this.proxySeen.get(seen.peer) || { header: seen.header, at: now, clients: new Map<string, number>() };
            p.header = seen.header;
            p.at = now;
            const h = createHash('sha256').update(seen.client).digest('hex').slice(0, 12);
            const isNew = !p.clients.has(h) && p.clients.size < 10;
            p.clients.set(h, now);
            this.proxySeen.set(seen.peer, p);
            if (this.proxySeen.size > 20) this.proxySeen.delete(this.proxySeen.keys().next().value as string);
            // Persist when something new was seen, else at most hourly.
            if (isNew || now - this.proxyPersistAt > 3_600_000) {
                this.proxyPersistAt = now;
                void this.persistProxySeen().catch(() => undefined);
            }
        } catch { /* never affects the request */ }
    }

    private async persistProxySeen(): Promise<void> {
        const stored = await this.loadProxySeen();
        for (const [peer, p] of this.proxySeen) {
            const prev = stored[peer] || { header: p.header, at: 0, seen: {} as Record<string, number> };
            const merged: Record<string, number> = { ...prev.seen };
            for (const [h, at] of p.clients) merged[h] = at;
            const top = Object.entries(merged).sort((a, b) => b[1] - a[1]).slice(0, 10);
            stored[peer] = { header: p.header, at: p.at, seen: Object.fromEntries(top) };
        }
        const peers = Object.entries(stored).sort((a, b) => b[1].at - a[1].at).slice(0, 5);
        await this.prefs.set('proxyHint.peers', JSON.stringify(Object.fromEntries(peers)));
    }

    private async loadProxySeen(): Promise<Record<string, { header: string; at: number; seen: Record<string, number> }>> {
        try {
            const raw = await this.prefs.get('proxyHint.peers');
            const v = raw ? JSON.parse(raw) : {};
            const weekAgo = Date.now() - 7 * 86_400_000;
            const out: Record<string, { header: string; at: number; seen: Record<string, number> }> = {};
            for (const [peer, p] of Object.entries<any>(v || {})) {
                if (!p || Number(p.at) < weekAgo) continue;
                out[peer] = { header: String(p.header || 'x-forwarded-for'), at: Number(p.at), seen: p.seen && typeof p.seen === 'object' ? p.seen : {} };
            }
            return out;
        } catch { return {}; }
    }

    private async dismissedProxies(): Promise<Record<string, number>> {
        try { const raw = await this.prefs.get('proxyHint.dismissed'); return raw ? JSON.parse(raw) || {} : {}; } catch { return {}; }
    }

    /** The notice for the Overview tab, or null. */
    async proxyHint(trusted: string[] = []): Promise<ProxyHint | null> {
        await this.persistProxySeen().catch(() => undefined);
        const stored = await this.loadProxySeen();
        const dismissed = await this.dismissedProxies();
        const peers: string[] = [];
        const clients = new Set<string>();
        let header = '';
        for (const [peer, p] of Object.entries(stored).sort((a, b) => b[1].at - a[1].at)) {
            if (dismissed[peer] || trusted.some(t => ipInCidr(peer, t))) continue;
            peers.push(peer);
            header = header || p.header;
            for (const h of Object.keys(p.seen)) clients.add(h);
        }
        if (!peers.length || clients.size < PROXY_HINT_MIN_CLIENTS) return null;
        return { peers: peers.slice(0, 3), header, clients: clients.size };
    }

    /** "Not my proxy": the peers shown are never pointed out again. */
    async dismissProxyHint(trusted: string[] = []): Promise<void> {
        const hint = await this.proxyHint(trusted);
        if (!hint) return;
        const d = await this.dismissedProxies();
        for (const ip of hint.peers) d[ip] = Date.now();
        const top = Object.entries(d).sort((a, b) => b[1] - a[1]).slice(0, 50);
        await this.prefs.set('proxyHint.dismissed', JSON.stringify(Object.fromEntries(top)));
    }

    // ── Pre-charge check (Hold / Enforce) ─────────────────────────────────
    /**
     * Score an order on its move to ArrangingPayment, before any payment is
     * taken. In hold or enforce mode (enforce falls back to hold without a
     * licence) a block-level score, or an address in its failed-payment
     * cooldown, is refused: the transition fails with a neutral message and
     * the attempt is logged as `refused`. Everything else passes and nothing
     * is logged (the order is scored again, in full, once placed).
     * Fails OPEN: any internal error lets the order through.
     */
    async preChargeCheck(ctx: RequestContext, order: Order): Promise<{ allowed: boolean; message?: string; assessment?: FraudAssessment }> {
        try {
            if (this.options.preChargeCheck === false) return { allowed: true };
            const channelId = Number(ctx.channelId || 1);
            const cfg = await this.getConfig(channelId);
            if (!cfg.enabled || cfg.mode === 'off' || cfg.mode === 'monitor') return { allowed: true };
            const ipOpts = { trustedProxies: this.options.trustedProxies, trustCloudflareHeader: this.options.trustCloudflareHeader };
            const req: any = (ctx as any).req;
            this.noteIgnoredForwarding(req, ipOpts);
            const ip = normaliseIp((order.customFields as any)?.ip) || (req ? clientIpFromRequest(req, ipOpts) : '') || undefined;
            let email = order.customer?.emailAddress || '';
            if (!email && (order as any).customerId) {
                const [c] = await this.db.query(`SELECT \`emailAddress\` AS emailAddress FROM customer WHERE id = ?`, [Number((order as any).customerId)]).catch(() => []);
                email = c?.emailAddress || '';
            }
            const input: AssessInput = {
                channelId, ip, email,
                orderValuePence: order.subTotalWithTax || 0,
                currencyCode: (order as any).currencyCode,
                countryCode: order.billingAddress?.countryCode || order.shippingAddress?.countryCode || undefined,
                shippingCountryCode: order.shippingAddress?.countryCode || undefined,
                billingPostalCode: order.billingAddress?.postalCode || undefined,
                shippingPostalCode: order.shippingAddress?.postalCode || undefined,
                orderId: Number(order.id), orderCode: order.code,
                unplaced: true,
            };
            const a = await this.assess(input);
            if (a.allowlisted || a.protectionActive === false) return { allowed: true, assessment: a };
            const blockLevel = a.level === 'blocked' && (a.action === 'hold' || a.action === 'block');
            const cooling = !blockLevel && ip ? (await this.failedPaymentState(ip, cfg)).coolingDown : false;
            this.publish(new FraudAssessedEvent(ctx, this.subjectOf(input), a, 'pre-charge', blockLevel || cooling ? 'refused' : 'passed'));
            if (!blockLevel && !cooling) return { allowed: true, assessment: a };
            const logged: FraudAssessment = { ...a, signals: cooling && !blockLevel
                ? [...a.signals, { key: 'failed_payment_cooldown', label: 'Failed-payment cooldown', points: 0, detail: `address in its ${cfg.cooldownMinutesAfterFailedPayment}-minute cooldown after repeated failed payments` }]
                : a.signals };
            await this.logAssessment(input, logged, 'refused');
            this.publish(new FraudPaymentRefusedEvent(ctx, this.subjectOf(input), a, blockLevel ? 'block-level' : 'failed-payment-cooldown'));
            Logger.warn(`Order ${order.code} refused before payment (score ${a.score}/100, ${blockLevel ? 'block level' : 'failed-payment cooldown'})`, loggerCtx);
            void this.alertRefused(input, a, blockLevel ? 'block-level' : 'failed-payment-cooldown');
            return {
                allowed: false, assessment: a,
                message: cooling && !blockLevel
                    ? 'We could not accept a payment from this connection right now. Please try again later or contact us.'
                    : 'We could not accept this order. Please contact us if you think this is a mistake.',
            };
        } catch (e: any) {
            Logger.warn(`Pre-charge check failed open for ${order?.code}: ${e?.message || e}`, loggerCtx);
            return { allowed: true };
        }
    }

    /** Premium alert for a refusal (e-mail + chat); silent on the free tier. */
    private async alertRefused(input: AssessInput, a: FraudAssessment, reason: string): Promise<void> {
        try {
            const money = formatMinor(input.orderValuePence, input.currencyCode);
            await this.notifyOps({
                event: 'payment.refused',
                text: `⛔ Order ${input.orderCode || ''} from ${input.email || 'unknown'} refused before payment (${reason}, score ${a.score}/100).`,
                orderCode: input.orderCode, email: input.email, score: a.score, level: a.level,
                signals: a.signals.map(sg => ({ key: sg.key, label: sg.label, points: sg.points })),
            });
            const notif = await this.getNotificationConfig();
            if (notif.notifyOnBlocked) {
                await this.sendAdminAlert(`Order ${input.orderCode || ''} refused before payment (score ${a.score})`, refusedAlert({
                    orderCode: input.orderCode || '', email: input.email || '', score: a.score, level: a.level,
                    signals: a.signals, amount: money, reason,
                }));
            }
        } catch { /* alerts never affect the order */ }
    }

    // ── Unpaid orders ──────────────────────────────────────────────────
    /**
     * Orders that reached ArrangingPayment and were never placed (abandoned,
     * or every payment failed) are scored once after a 15-minute grace and
     * logged as `unpaid`, so velocity counts the attempt and the order shows
     * its score. No case, no hold, no alert. If the order is placed later it
     * is scored again in full.
     */
    async scoreUnpaidOrders(limit = 100): Promise<number> {
        const rows = await this.db.query(
            `SELECT o.id FROM \`order\` o
             WHERE o.state = 'ArrangingPayment' AND o.active = TRUE AND o.\`orderPlacedAt\` IS NULL
               AND o.\`customerId\` IS NOT NULL
               AND o.\`updatedAt\` < DATE_SUB(NOW(), INTERVAL 15 MINUTE)
               AND o.\`updatedAt\` > DATE_SUB(NOW(), INTERVAL 24 HOUR)
               AND NOT EXISTS (SELECT 1 FROM fraud_log l WHERE l.orderId = o.id)
             ORDER BY o.id LIMIT ${Math.max(1, Math.min(limit, 500))}`,
        ).catch(() => []);
        let n = 0;
        for (const r of rows) {
            try {
                const [o] = await this.db.query(
                    `SELECT o.id, o.code, o.\`subTotalWithTax\` AS subTotalWithTax, o.\`currencyCode\` AS currencyCode, o.\`customFieldsIp\` AS ip,
                            c.\`emailAddress\` AS email,
                            (SELECT oc.\`channelId\` FROM order_channels_channel oc WHERE oc.\`orderId\` = o.id ORDER BY oc.\`channelId\` DESC LIMIT 1) AS channelId
                     FROM \`order\` o LEFT JOIN customer c ON c.id = o.\`customerId\` WHERE o.id = ?`, [Number(r.id)],
                ).catch(() => []);
                if (!o) continue;
                const input: AssessInput = {
                    channelId: Number(o.channelId || 1), ip: normaliseIp(o.ip) || undefined, email: o.email || '',
                    orderValuePence: Number(o.subTotalWithTax || 0), currencyCode: o.currencyCode || undefined,
                    orderId: Number(o.id), orderCode: o.code, unplaced: true,
                };
                const a = await this.assess(input);
                await this.logAssessment(input, a, 'unpaid');
                this.publish(new FraudAssessedEvent(undefined, this.subjectOf(input), a, 'unpaid', 'unpaid'));
                n++;
            } catch (e: any) {
                Logger.debug(`Unpaid scoring failed for order #${r.id}: ${e?.message}`, loggerCtx);
            }
        }
        return n;
    }

    /** Retention in force: the Settings tab value, else the init option, else 180. */
    async effectiveRetentionDays(): Promise<number> {
        return (await this.getGeneralSettings().catch(() => null))?.logRetentionDays ?? (this.options.logRetentionDays ?? 180);
    }

    // ── Lists ──────────────────────────────────────────────────────────
    async listEntries(list: 'whitelist' | 'blocklist', manualOnly = true): Promise<any[]> {
        if (list === 'whitelist') {
            return this.db.query(`SELECT * FROM fraud_whitelist ORDER BY createdAt DESC LIMIT 500`).catch(() => []);
        }
        const where = manualOnly ? `WHERE source = 'manual'` : '';
        return this.db.query(`SELECT * FROM fraud_blocklist ${where} ORDER BY createdAt DESC LIMIT 500`).catch(() => []);
    }

    async addEntry(list: 'whitelist' | 'blocklist', type: string, value: string, note?: string): Promise<void> {
        let v = String(value || '').trim().toLowerCase();
        if (!v) throw new Error('Empty value');
        if (!['ip', 'ip_range', 'email', 'email_domain'].includes(type)) throw new Error('Unknown list type');
        if (type === 'ip') v = normaliseIp(v);
        if (type === 'ip_range' && !isCidr(v)) throw new Error('Ranges must be CIDR notation, e.g. 203.0.113.0/24 or 2001:db8::/32');
        if (type === 'email') { const n = normalizeEmail(v); if (!n) throw new Error('Not an email address'); v = n.canonical || n.email; }
        if (type === 'email_domain' && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(v)) throw new Error('Not a domain');
        if (list === 'whitelist') {
            await this.db.query(
                `INSERT INTO fraud_whitelist (type, value, note, createdAt) VALUES (?, ?, ?, NOW())`,
                [type, v, note || ''],
            );
        } else {
            await this.db.query(
                `INSERT INTO fraud_blocklist (listType, value, source, note, createdAt, updatedAt)
                 VALUES (?, ?, 'manual', ?, NOW(), NOW())`,
                [type, v, note || ''],
            );
        }
    }

    async removeEntry(list: 'whitelist' | 'blocklist', id: number): Promise<void> {
        if (list === 'whitelist') {
            await this.db.query(`DELETE FROM fraud_whitelist WHERE id = ?`, [id]);
        } else {
            // Manual rows only — feed rows are managed by sync.
            await this.db.query(`DELETE FROM fraud_blocklist WHERE id = ? AND source = 'manual'`, [id]);
        }
    }

    async listStatus(): Promise<any> {
        const lists = await this.db.query(
            `SELECT listType, source, COUNT(*) AS entries, MAX(updatedAt) AS lastUpdated
             FROM fraud_blocklist GROUP BY listType, source ORDER BY entries DESC`,
        ).catch(() => []);
        const [wl] = await this.db.query(`SELECT COUNT(*) AS n FROM fraud_whitelist`).catch(() => [{ n: 0 }]);
        const [manual] = await this.db.query(
            `SELECT COUNT(*) AS n FROM fraud_blocklist WHERE source = 'manual'`,
        ).catch(() => [{ n: 0 }]);
        return { lists, whitelistCount: Number(wl?.n || 0), manualBlocklistCount: Number(manual?.n || 0) };
    }

    // ── Feed sync ──────────────────────────────────────────────────────
    async syncSource(sourceKey: string): Promise<{ success: boolean; entries: number; message: string }> {
        const source = FRAUD_SOURCES[sourceKey];
        if (!source) return { success: false, entries: 0, message: 'Unknown source' };
        try {
            const data = await this.fetchSourceData(source);
            const inserted = await this.parseAndStore(sourceKey, source.type, data);
            Logger.info(`Synced ${inserted} entries from ${source.name}`, loggerCtx);
            return { success: true, entries: inserted, message: `Synced ${inserted} entries from ${source.name}` };
        } catch (e: any) {
            Logger.error(`Feed sync failed for ${source.name}: ${e.message}`, loggerCtx);
            return { success: false, entries: 0, message: `Failed: ${e.message}` };
        }
    }

    /**
     * Feed data for a built-in source. HULO-curated lists come from the HULO
     * licence server with this install's licence key or evaluation token (no
     * shop or shopper data is sent). Only when HULO is unreachable does the
     * sync fall back to the public upstream; a refused key gets nothing, and
     * any failure leaves the last good rows in place.
     */
    private async fetchSourceData(source: FraudSource): Promise<string> {
        if (!source.hosted) return this.fetchUrl(source.url);
        const r = await hostedRequest<string>(FRAUD_PREVENTION_PACKAGE, `/hosted/fraud-feed/${encodeURIComponent(source.hosted)}`, {
            as: 'text', timeoutMs: 20_000, maxBytes: 30 * 1024 * 1024,
        });
        if (r.state === 'ok' && typeof r.body === 'string') return r.body;
        if (r.state === 'licence-required') {
            throw new Error('the HULO-curated list needs a valid licence key or an active evaluation');
        }
        Logger.warn(`HULO feed ${source.hosted} unavailable (${r.reason || r.status}); using the public upstream this time`, loggerCtx);
        return this.fetchUrl(source.url);
    }

    /** Retry a statement a few times when InnoDB / Postgres reports a deadlock or lock timeout. */
    private async withLockRetry<T>(fn: () => Promise<T>, what: string): Promise<T> {
        let last: any;
        for (let attempt = 1; attempt <= 4; attempt++) {
            try { return await fn(); } catch (e: any) {
                const code = String(e?.code || e?.errno || '');
                const msg = String(e?.message || '');
                const retryable = code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT' || code === '40P01' || code === '1213' || code === '1205' || /deadlock|lock wait timeout/i.test(msg);
                if (!retryable || attempt === 4) throw e;
                last = e;
                Logger.warn(`${what}: ${msg.slice(0, 80)} — retry ${attempt}/3`, loggerCtx);
                await new Promise(r => setTimeout(r, 250 * attempt * attempt));
            }
        }
        throw last;
    }

    /** Delete rows by source in id-chunks (portable, short locks). */
    private async deleteSourceRows(source: string): Promise<number> {
        let removed = 0;
        for (;;) {
            const rows: any[] = await this.db.query(`SELECT id FROM fraud_blocklist WHERE source = ? ORDER BY id LIMIT 2000`, [source]);
            if (!rows.length) return removed;
            const ids = rows.map(r => Number(r.id));
            await this.withLockRetry(() => this.db.query(`DELETE FROM fraud_blocklist WHERE id IN (${ids.map(() => '?').join(',')})`, ids), `delete ${source}`);
            removed += ids.length;
        }
    }

    /**
     * Parse a line-based feed and replace this source's blocklist rows.
     * Unchanged feeds (same content hash as last time) are skipped entirely;
     * changed feeds are loaded under a staging source key first and swapped
     * in afterwards, so the live rows are never absent and every statement is
     * small enough not to block the order-scoring reads.
     */
    private async parseAndStore(sourceKey: string, type: string, data: string): Promise<number> {
        const lines = Array.from(new Set(
            data.split('\n')
                .map(l => l.trim())
                // Spamhaus DROP lines look like "1.2.3.0/24 ; SBL12345" — keep the CIDR only.
                .map(l => l.split(';')[0].split(/\s+/)[0].trim())
                .filter(l => l && !l.startsWith('#') && !l.startsWith('//'))
                .map(l => l.toLowerCase()),
        ));
        const contentHash = createHash('sha256').update(lines.join('\n')).digest('hex');
        const [state]: any[] = await this.db.query(`SELECT contentHash, entries FROM fraud_feed_state WHERE source = ?`, [sourceKey]).catch(() => []);
        if (state && state.contentHash === contentHash && Number(state.entries) === lines.length) {
            const [{ n }]: any[] = await this.db.query(`SELECT COUNT(*) AS n FROM fraud_blocklist WHERE source = ?`, [sourceKey]);
            if (Number(n) === lines.length) {
                await this.db.query(`UPDATE fraud_feed_state SET syncedAt = NOW() WHERE source = ?`, [sourceKey]).catch(() => undefined);
                return lines.length;
            }
        }
        const staging = `${sourceKey}~staging`;
        await this.deleteSourceRows(staging);
        const batchSize = 500;
        for (let i = 0; i < lines.length; i += batchSize) {
            const batch = lines.slice(i, i + batchSize);
            const placeholders = batch.map(() => `(?, ?, ?, '', NOW(), NOW())`).join(',');
            const params = batch.flatMap(v => [type, v, staging]);
            await this.withLockRetry(() => this.db.query(
                `INSERT INTO fraud_blocklist (listType, value, source, note, createdAt, updatedAt) VALUES ${placeholders}`,
                params,
            ), `insert ${sourceKey}`);
        }
        // Swap: old rows out, staging rows in — both in id-chunks.
        await this.deleteSourceRows(sourceKey);
        for (;;) {
            const rows: any[] = await this.db.query(`SELECT id FROM fraud_blocklist WHERE source = ? ORDER BY id LIMIT 2000`, [staging]);
            if (!rows.length) break;
            const ids = rows.map(r => Number(r.id));
            await this.withLockRetry(() => this.db.query(`UPDATE fraud_blocklist SET source = ? WHERE id IN (${ids.map(() => '?').join(',')})`, [sourceKey, ...ids]), `swap ${sourceKey}`);
        }
        await this.db.query(`DELETE FROM fraud_feed_state WHERE source = ?`, [sourceKey]).catch(() => undefined);
        await this.db.query(`INSERT INTO fraud_feed_state (source, contentHash, entries, syncedAt) VALUES (?, ?, ?, NOW())`, [sourceKey, contentHash, lines.length]).catch(() => undefined);
        return lines.length;
    }

    private syncInFlight = false;

    async syncAll(): Promise<{ results: any[] }> {
        if (this.syncInFlight) return { results: [{ source: 'all', success: false, entries: 0, message: 'A feed sync is already running' }] };
        this.syncInFlight = true;
        // Cross-process lock (server + worker, several instances): a database advisory lock. Both MariaDB's
        // GET_LOCK and Postgres advisory locks are bound to the session that took them, so one query runner
        // (one pooled connection) is held for the whole sync and releases it — going through the pool would
        // release on a different connection and leave the lock behind until that connection closed.
        const runner = this.connection.rawConnection.createQueryRunner();
        let dbLock = false;
        try {
            await runner.connect();
            const acquired = this.db.dialect === 'postgres'
                ? await runner.query(`SELECT pg_try_advisory_lock(${FEED_SYNC_LOCK_KEY}) AS ok`).catch(() => null) // sql-guard: dialect-specific (session-bound advisory lock)
                : await runner.query(`SELECT GET_LOCK('hulo_fraud_feed_sync', 0) AS ok`).catch(() => null); // sql-guard: dialect-specific (session-bound advisory lock)
            const row = Array.isArray(acquired) ? acquired[0] : null;
            if (row && (row.ok === false || row.ok === 0 || row.ok === '0' || row.ok === 'f')) {
                return { results: [{ source: 'all', success: false, entries: 0, message: 'A feed sync is already running in another process' }] };
            }
            dbLock = !!row;
            return await this.syncAllInner();
        } finally {
            this.syncInFlight = false;
            if (dbLock) {
                await (this.db.dialect === 'postgres'
                    ? runner.query(`SELECT pg_advisory_unlock(${FEED_SYNC_LOCK_KEY})`) // sql-guard: dialect-specific (session-bound advisory lock)
                    : runner.query(`SELECT RELEASE_LOCK('hulo_fraud_feed_sync')`)).catch(() => undefined); // sql-guard: dialect-specific (session-bound advisory lock)
            }
            await runner.release().catch(() => undefined);
        }
    }

    private async syncAllInner(): Promise<{ results: any[] }> {
        const results = [];
        for (const key of Object.keys(FRAUD_SOURCES)) {
            results.push({ source: key, ...(await this.syncSource(key)) });
        }
        // User-defined feeds ride the same nightly sync.
        for (const feed of await this.listCustomFeeds()) {
            if (!feed.enabled) continue;
            results.push({ source: `custom:${feed.id}`, name: feed.name, ...(await this.syncCustomFeed(feed.id)) });
        }
        return { results };
    }

    // ── Custom (user-defined) feeds ─────────────────────────────────────
    private customSourceKey(id: number): string { return `custom-${id}`; }

    async listCustomFeeds(): Promise<any[]> {
        return this.db.query(`SELECT * FROM fraud_custom_feed ORDER BY createdAt DESC`).catch(() => []);
    }

    async addCustomFeed(name: string, url: string, listType: string): Promise<{ ok: boolean; id?: number; message?: string }> {
        const cleanName = String(name || '').trim().slice(0, 120);
        const cleanUrl = String(url || '').trim().slice(0, 1024);
        const type = ['ip', 'ip_range', 'email_domain', 'email'].includes(listType) ? listType : 'ip';
        if (!cleanName) return { ok: false, message: 'A name is required.' };
        const urlErr = this.validateFeedUrl(cleanUrl);
        if (urlErr) return { ok: false, message: urlErr };
        const res = await this.db.query(
            `INSERT INTO fraud_custom_feed (name, url, listType, enabled, createdAt, updatedAt)
             VALUES (?, ?, ?, 1, NOW(), NOW())`,
            [cleanName, cleanUrl, type],
            { needInsertId: true },
        );
        return { ok: true, id: res.insertId };
    }

    async updateCustomFeed(id: number, patch: { name?: string; url?: string; listType?: string; enabled?: boolean }): Promise<{ ok: boolean; message?: string }> {
        const sets: string[] = [];
        const params: any[] = [];
        if (patch.name !== undefined) { sets.push('name = ?'); params.push(String(patch.name).trim().slice(0, 120)); }
        if (patch.url !== undefined) {
            const err = this.validateFeedUrl(String(patch.url).trim());
            if (err) return { ok: false, message: err };
            sets.push('url = ?'); params.push(String(patch.url).trim().slice(0, 1024));
        }
        if (patch.listType !== undefined && ['ip', 'ip_range', 'email_domain', 'email'].includes(patch.listType)) {
            sets.push('listType = ?'); params.push(patch.listType);
        }
        if (typeof patch.enabled === 'boolean') { sets.push('enabled = ?'); params.push(patch.enabled ? 1 : 0); }
        if (!sets.length) return { ok: true };
        sets.push('updatedAt = NOW()');
        params.push(id);
        await this.db.query(`UPDATE fraud_custom_feed SET ${sets.join(', ')} WHERE id = ?`, params);
        return { ok: true };
    }

    async removeCustomFeed(id: number): Promise<void> {
        await this.db.query(`DELETE FROM fraud_blocklist WHERE source = ?`, [this.customSourceKey(id)]);
        await this.db.query(`DELETE FROM fraud_custom_feed WHERE id = ?`, [id]);
    }

    async syncCustomFeed(id: number): Promise<{ success: boolean; entries: number; message: string }> {
        const rows = await this.db.query(`SELECT * FROM fraud_custom_feed WHERE id = ?`, [id]);
        const feed = rows[0];
        if (!feed) return { success: false, entries: 0, message: 'Feed not found' };
        try {
            const data = await this.fetchUrl(feed.url, 0, true);
            const inserted = await this.parseAndStore(this.customSourceKey(id), feed.listType, data);
            await this.db.query(
                `UPDATE fraud_custom_feed SET lastSyncedAt = NOW(), lastCount = ?, lastError = NULL, updatedAt = NOW() WHERE id = ?`,
                [inserted, id],
            );
            Logger.info(`Synced ${inserted} entries from custom feed "${feed.name}"`, loggerCtx);
            return { success: true, entries: inserted, message: `Synced ${inserted} entries from ${feed.name}` };
        } catch (e: any) {
            await this.db.query(
                `UPDATE fraud_custom_feed SET lastSyncedAt = NOW(), lastError = ?, updatedAt = NOW() WHERE id = ?`,
                [String(e.message).slice(0, 255), id],
            );
            Logger.error(`Custom feed sync failed for "${feed.name}": ${e.message}`, loggerCtx);
            return { success: false, entries: 0, message: `Failed: ${e.message}` };
        }
    }

    /** Reject non-http(s) schemes and internal targets (SSRF guard, see feed-url.ts). */
    private validateFeedUrl(url: string): string | null {
        return validateFeedUrl(url);
    }

    /** `guarded` (admin-entered custom feeds): every hop is re-validated and
     *  host names must resolve to public addresses only. */
    private fetchUrl(url: string, hops = 0, guarded = false): Promise<string> {
        return new Promise((resolve, reject) => {
            if (hops > 4) return reject(new Error('Too many redirects'));
            if (guarded) {
                const err = validateFeedUrl(url);
                if (err) return reject(new Error(err));
            }
            const client = url.startsWith('https') ? https : http;
            const req = client.get(url, guarded ? { timeout: 30_000, lookup: guardedLookup as any } : { timeout: 30_000 }, res => {
                if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    let next: string;
                    try { next = new URL(String(res.headers.location), url).toString(); } catch { return reject(new Error('Bad redirect')); }
                    this.fetchUrl(next, hops + 1, guarded).then(resolve).catch(reject);
                    return;
                }
                if (res.statusCode && res.statusCode >= 400) {
                    res.resume();
                    return reject(new Error(`HTTP ${res.statusCode}`));
                }
                const MAX_BYTES = 30 * 1024 * 1024; // 30 MB cap
                const chunks: Buffer[] = [];
                let bytes = 0;
                res.on('data', (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > MAX_BYTES) { req.destroy(); reject(new Error('Feed too large (>30 MB)')); return; }
                    chunks.push(chunk);
                });
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            });
            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        });
    }

    // ── IP intelligence cache ──────────────────────────────────────────
    private async getIpIntel(ip: string): Promise<IpIntel> {
        ip = normaliseIp(ip);
        const rows = await this.db.query(
            `SELECT * FROM fraud_ip_intel WHERE ip = ? AND checkedAt > DATE_SUB(NOW(), INTERVAL 30 DAY)`,
            [ip],
        ).catch(() => []);
        if (rows.length) {
            return {
                ip, countryCode: rows[0].countryCode || null,
                isVpnOrProxy: !!rows[0].isVpnOrProxy, isHosting: !!rows[0].isHosting, resolved: true,
            };
        }
        // Opt-in: no lookup unless IP intelligence is on and an ip-api.com Pro key is set.
        const general = await this.getGeneralSettings().catch(() => null);
        if (!general?.ipIntelEnabled) return { ip, countryCode: null, isVpnOrProxy: false, isHosting: false, resolved: false };
        const intel = await lookupIpIntel(ip, { apiKey: await this.ipIntelKey() });
        if (intel.resolved) {
            await this.db.query(
                `INSERT INTO fraud_ip_intel (ip, countryCode, isVpnOrProxy, isHosting, checkedAt)
                 VALUES (?, ?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE countryCode=VALUES(countryCode), isVpnOrProxy=VALUES(isVpnOrProxy),
                    isHosting=VALUES(isHosting), checkedAt=NOW()`,
                [intel.ip, intel.countryCode, intel.isVpnOrProxy ? 1 : 0, intel.isHosting ? 1 : 0],
                { conflictColumns: ['ip'] },
            ).catch(() => undefined);
        }
        return intel;
    }

    // ── Customer dossier (Lookup tab) ──────────────────────────────────
    async customerProfile(email: string): Promise<any> {
        const norm = normalizeEmail(email);
        if (!norm) return { error: 'invalid email' };
        const like = norm.canonical === norm.email ? [norm.email] : [norm.email, norm.canonical];
        const ph = like.map(() => '?').join(',');

        const [totals] = await this.db.query(
            `SELECT COUNT(*) AS orders,
                    COALESCE(SUM(o.\`subTotalWithTax\`), 0) AS lifetimeValue,
                    SUM(CASE WHEN o.state IN ('PaymentSettled','Delivered') THEN 1 ELSE 0 END) AS settled,
                    SUM(CASE WHEN o.state = 'Cancelled' THEN 1 ELSE 0 END) AS cancelled,
                    MIN(o.\`orderPlacedAt\`) AS firstOrder, MAX(o.\`orderPlacedAt\`) AS lastOrder
             FROM \`order\` o JOIN customer c ON c.id = o.\`customerId\`
             WHERE c.\`emailAddress\` IN (${ph})`, like,
        );
        const recentOrders = await this.db.query(
            `SELECT o.code, o.state, o.\`subTotalWithTax\` AS subTotalWithTax, o.\`orderPlacedAt\` AS orderPlacedAt, o.\`customFieldsIp\` AS ip
             FROM \`order\` o JOIN customer c ON c.id = o.\`customerId\`
             WHERE c.\`emailAddress\` IN (${ph})
             ORDER BY o.\`orderPlacedAt\` DESC LIMIT 10`, like,
        );
        const [failedPayments] = await this.db.query(
            `SELECT COUNT(*) AS n FROM payment p
             JOIN \`order\` o ON o.id = p.\`orderId\` JOIN customer c ON c.id = o.\`customerId\`
             WHERE c.\`emailAddress\` IN (${ph}) AND p.state IN ('Declined','Error','Cancelled')`, like,
        );
        const cases = await this.db.query(
            `SELECT id, orderCode, riskScore, status, createdAt, reviewNotes
             FROM fraud_blocked_orders WHERE email IN (${ph}) ORDER BY createdAt DESC LIMIT 10`, like,
        ).catch(() => []);
        const logRows = await this.db.query(
            `SELECT createdAt, orderCode, riskScore, riskLevel, action FROM fraud_log
             WHERE email IN (${ph}) ORDER BY createdAt DESC LIMIT 10`, like,
        ).catch(() => []);
        const onAllowlist = await this.isAllowlisted(norm.email, norm.domain, undefined);
        const blocked = await this.db.query(
            `SELECT id FROM fraud_blocklist
             WHERE (listType = 'email' AND value = ?) OR (listType = 'email_domain' AND value = ?) LIMIT 1`,
            [norm.email, norm.domain],
        ).catch(() => []);

        return {
            email: norm.email, canonical: norm.canonical, domain: norm.domain,
            usedPlusAddressing: norm.usedPlusAddressing,
            totals: totals || {}, recentOrders,
            failedPayments: Number(failedPayments?.n || 0),
            cases, log: logRows,
            onAllowlist, onBlocklist: blocked.length > 0,
        };
    }

    /** Silently blocklist a case's identity (email + canonical + IP) so
     *  future attempts stop at the door — used with quiet rejections so
     *  a fraudster learns nothing. */
    async blocklistCaseIdentity(caseRow: any, caseId: number): Promise<string[]> {
        const added: string[] = [];
        const note = `rejected case #${caseId}`;
        const norm = caseRow.email ? normalizeEmail(caseRow.email) : null;
        const values: Array<[string, string]> = [];
        if (norm) {
            values.push(['email', norm.email]);
            if (norm.canonical !== norm.email) values.push(['email', norm.canonical]);
        }
        if (caseRow.ip) values.push(['ip', String(caseRow.ip)]);
        for (const [type, value] of values) {
            const exists = await this.db.query(
                `SELECT id FROM fraud_blocklist WHERE listType = ? AND value = ? LIMIT 1`, [type, value],
            ).catch(() => []);
            if (!exists.length) {
                await this.addEntry('blocklist', type, value, note);
                added.push(`${type}:${value}`);
            }
        }
        return added;
    }

    // ── Auto-release (weekend safety valve) ────────────────────────────
    async autoReleaseStale(): Promise<number> {
        const configs = await this.db.query(
            `SELECT channelId, autoApproveAfterHours FROM fraud_config WHERE autoApproveAfterHours > 0`,
        ).catch(() => []);
        let released = 0;
        for (const cfg of configs) {
            const stale = await this.db.query(
                `SELECT id FROM fraud_blocked_orders
                 WHERE status = 'pending' AND channelId = ?
                   AND createdAt < DATE_SUB(NOW(), INTERVAL ? HOUR)`,
                [cfg.channelId, cfg.autoApproveAfterHours],
            ).catch(() => []);
            for (const row of stale) {
                const r = await this.resolveCase(Number(row.id), 'approved',
                    `auto-approved after ${cfg.autoApproveAfterHours}h unreviewed`, { auto: true });
                if (r.ok) {
                    released++;
                    Logger.warn(`Fraud case #${row.id} auto-approved after ${cfg.autoApproveAfterHours}h`, loggerCtx);
                    if (r.caseRow?.email) {
                        await this.sendCustomerTemplate(Number(cfg.channelId), 'approved', r.caseRow.email,
                            { orderCode: r.caseRow.orderCode }).catch(() => undefined);
                    }
                    await this.notifyOps({
                        event: 'case.auto_released',
                        text: `⏱ Fraud case #${row.id} (order ${r.caseRow?.orderCode || '?'}) auto-approved after ${cfg.autoApproveAfterHours}h unreviewed`,
                        orderCode: r.caseRow?.orderCode,
                    }).catch(() => undefined);
                }
            }
        }
        return released;
    }

    // ── Ops notifications (Slack / Discord / Teams / Telegram / webhook) ─
    /** Chat / webhook alerts are premium (licence or evaluation), like the e-mail alerts. */
    async notifyOps(ev: OpsEvent): Promise<void> {
        if (!premiumActive()) return;
        try {
            const rows = await this.db.query(`SELECT * FROM fraud_notification_config LIMIT 1`).catch(() => []);
            if (!rows.length) return;
            await fanOutOpsEvent(rows[0], ev);
        } catch (e: any) {
            Logger.debug(`Ops fan-out failed: ${e.message}`, loggerCtx);
        }
    }

    /** Back-compat alias for 0.2.0 callers. */
    async sendSlackAlert(text: string): Promise<void> {
        await this.notifyOps({ event: 'case.held', text });
    }

    // ── Customer message templates ─────────────────────────────────────
    async getTemplates(channelId: number): Promise<Record<MessageKind, { subject: string; body: string; isDefault: boolean }>> {
        const rows = await this.db.query(
            `SELECT kind, subject, body FROM fraud_message_templates WHERE channelId = ?`, [channelId],
        ).catch(() => []);
        const out: any = {};
        for (const kind of ['held', 'approved', 'rejected'] as MessageKind[]) {
            const row = rows.find((r: any) => r.kind === kind);
            out[kind] = row
                ? { subject: row.subject, body: row.body, isDefault: false }
                : { ...DEFAULT_TEMPLATES[kind], isDefault: true };
        }
        return out;
    }

    async saveTemplate(channelId: number, kind: MessageKind, subject: string, body: string): Promise<void> {
        await this.db.query(
            `INSERT INTO fraud_message_templates (channelId, kind, subject, body) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE subject = VALUES(subject), body = VALUES(body)`,
            [channelId, kind, subject, body],
            { conflictColumns: ['channelId', 'kind'] },
        );
    }

    async resetTemplate(channelId: number, kind: MessageKind): Promise<void> {
        await this.db.query(
            `DELETE FROM fraud_message_templates WHERE channelId = ? AND kind = ?`, [channelId, kind],
        );
    }

    /** Render + send the customer message for a gating outcome. */
    async sendCustomerTemplate(
        channelId: number,
        kind: MessageKind,
        to: string,
        vars: { orderCode?: string; firstName?: string },
    ): Promise<void> {
        const mail = await this.renderCustomerMessage(channelId, kind, undefined, vars);
        await this.deliverCustomerMail(to, mail);
    }

    /** Template variables for customer notices (preview uses sample order values). */
    async customerVars(channelId: number, vars: { orderCode?: string; firstName?: string }) {
        const cfg = await this.getConfig(channelId);
        const notif = await this.getNotificationConfig();
        return {
            orderCode: vars.orderCode || '',
            firstName: vars.firstName || 'there',
            supportEmail: this.options.email?.supportEmail || notif.adminEmail || this.options.defaultAdminEmail || '',
            reviewHours: cfg.reviewHours ?? 24,
        };
    }

    /** A customer notice exactly as it is sent: subject, HTML in the shared layout, plain text.
     *  `override` renders an unsaved subject/body (the Settings preview). */
    async renderCustomerMessage(
        channelId: number, kind: MessageKind, override: { subject: string; body: string } | undefined,
        vars: { orderCode?: string; firstName?: string },
    ): Promise<{ subject: string; html: string; text: string }> {
        const tpl = override ?? (await this.getTemplates(channelId))[kind];
        const allVars = await this.customerVars(channelId, vars);
        return buildCustomerMessage(kind, tpl, allVars, this.emailBrand(true));
    }

    /** Header, accent, logo and footer for every e-mail (plugin `email` option). */
    emailBrand(customer = false): EmailBrand {
        const o = this.options.email || {};
        const from = this.smtpSettings()?.from || '';
        const display = /^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/.exec(from)?.[1]?.trim() || '';
        const domain = /@([^\s>]+)/.exec(from)?.[1] || '';
        let host = '';
        try { host = this.options.publicBaseUrl ? new URL(this.options.publicBaseUrl).hostname : ''; } catch { /* ignore */ }
        return {
            storeName: (o.storeName || '').trim() || display || host || domain || 'Our store',
            accentColor: o.accentColor || null,
            logoUrl: o.logoUrl || null,
            logoWidth: o.logoWidth ?? null,
            footerText: o.footerText || null,
            supportEmail: customer ? (o.supportEmail || null) : null,
        };
    }

    // ── Notifications ──────────────────────────────────────────────────
    async getNotificationConfig(): Promise<any> {
        return this.cached('notif', 30_000, () => this.loadNotificationConfig());
    }

    private async loadNotificationConfig(): Promise<any> {
        const rows = await this.db.query(`SELECT * FROM fraud_notification_config LIMIT 1`).catch(() => []);
        const smtp = this.smtpSettings();
        return {
            adminEmail: rows[0]?.adminEmail || this.options.defaultAdminEmail || smtp?.from || '',
            notifyOnBlocked: rows[0] ? !!rows[0].notifyOnBlocked : true,
            notifyOnHighRisk: rows[0] ? !!rows[0].notifyOnHighRisk : true,
            notifyOnApproval: rows[0] ? !!rows[0].notifyOnApproval : true,
            notifyOnRejection: rows[0] ? (rows[0].notifyOnRejection == null ? true : !!rows[0].notifyOnRejection) : true,
            blocklistOnReject: rows[0] ? !!rows[0].blocklistOnReject : false,
            slackWebhookUrl: rows[0]?.slackWebhookUrl || '',
            discordWebhookUrl: rows[0]?.discordWebhookUrl || '',
            teamsWebhookUrl: rows[0]?.teamsWebhookUrl || '',
            telegramBotToken: rows[0]?.telegramBotToken || '',
            telegramChatId: rows[0]?.telegramChatId || '',
            genericWebhookUrl: rows[0]?.genericWebhookUrl || '',
            genericWebhookSecret: rows[0]?.genericWebhookSecret || '',
            smtpConfigured: !!smtp,
        };
    }

    async saveNotificationConfig(body: any): Promise<void> {
        this.forget('notif');
        await this.db.query(
            `INSERT INTO fraud_notification_config (id, adminEmail, notifyOnBlocked, notifyOnHighRisk, notifyOnApproval, notifyOnRejection, blocklistOnReject,
                slackWebhookUrl, discordWebhookUrl, teamsWebhookUrl, telegramBotToken, telegramChatId,
                genericWebhookUrl, genericWebhookSecret)
             VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE adminEmail=VALUES(adminEmail), notifyOnBlocked=VALUES(notifyOnBlocked),
                notifyOnHighRisk=VALUES(notifyOnHighRisk), notifyOnApproval=VALUES(notifyOnApproval),
                notifyOnRejection=VALUES(notifyOnRejection), blocklistOnReject=VALUES(blocklistOnReject),
                slackWebhookUrl=VALUES(slackWebhookUrl), discordWebhookUrl=VALUES(discordWebhookUrl),
                teamsWebhookUrl=VALUES(teamsWebhookUrl), telegramBotToken=VALUES(telegramBotToken),
                telegramChatId=VALUES(telegramChatId), genericWebhookUrl=VALUES(genericWebhookUrl),
                genericWebhookSecret=VALUES(genericWebhookSecret)`,
            [body.adminEmail || '', body.notifyOnBlocked ? 1 : 0, body.notifyOnHighRisk ? 1 : 0, body.notifyOnApproval ? 1 : 0,
             body.notifyOnRejection ? 1 : 0, body.blocklistOnReject ? 1 : 0,
             body.slackWebhookUrl || null, body.discordWebhookUrl || null, body.teamsWebhookUrl || null,
             body.telegramBotToken || null, body.telegramChatId || null,
             body.genericWebhookUrl || null, body.genericWebhookSecret || null],
            { conflictColumns: ['id'] },
        );
    }

    private smtpSettings() {
        if (this.options.smtp) return this.options.smtp;
        if (process.env.SMTP_SERVER && process.env.SMTP_USER) {
            return {
                host: process.env.SMTP_SERVER,
                port: Number(process.env.SMTP_PORT || 587),
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASSWORD || '',
                from: process.env.SMTP_FROM || process.env.SMTP_USER,
            };
        }
        return null;
    }

    private mailer: { key: string; transport: any } | null = null;
    private transporter(smtp: { host: string; port: number; user: string; pass: string }) {
        const key = `${smtp.host}:${smtp.port}:${smtp.user}`;
        if (this.mailer?.key !== key) {
            try { this.mailer?.transport?.close?.(); } catch { /* ignore */ }
            this.mailer = { key, transport: nodemailer.createTransport({
                host: smtp.host, port: smtp.port, secure: smtp.port === 465, auth: { user: smtp.user, pass: smtp.pass },
                pool: true, maxConnections: 2, maxMessages: 100, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
            } as any) };
        }
        return this.mailer.transport;
    }
    private sendWithDeadline(message: any, ms = 25_000): Promise<void> {
        const smtp = this.smtpSettings();
        if (!smtp) return Promise.resolve();
        let timer: any;
        return Promise.race([
            this.transporter(smtp).sendMail(message).then(() => undefined),
            new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error(`SMTP send timed out after ${ms / 1000}s`)), ms); }),
        ]).finally(() => clearTimeout(timer));
    }

    /** Admin e-mail alerts are premium (licence or evaluation); they stop when it lapses.
     *  `content` is structured alert content (laid out in the shared compact design);
     *  a string is treated as trusted HTML for hosts that call this directly. */
    async sendAdminAlert(subject: string, content: AlertContent | string): Promise<void> {
        if (!premiumActive()) return;
        try {
            const smtp = this.smtpSettings();
            if (!smtp) return;
            const cfg = await this.getNotificationConfig();
            if (!cfg.adminEmail) return;
            const mail = typeof content === 'string'
                ? renderEmail({ brand: this.emailBrand(), heading: 'Fraud alert', blocks: [{ type: 'html', html: content }], compact: true, signOff: false })
                : alertEmail(content, this.emailBrand());
            await this.sendWithDeadline({
                from: smtp.from, to: cfg.adminEmail,
                subject: `[Fraud alert] ${subject}`,
                html: mail.html, text: mail.text,
            });
        } catch (e: any) {
            Logger.error(`Admin alert failed: ${e.message}`, loggerCtx);
        }
    }

    /** Send an already-rendered customer notice. */
    private async deliverCustomerMail(to: string, mail: { subject: string; html: string; text: string }): Promise<void> {
        try {
            const smtp = this.smtpSettings();
            if (!smtp || !to) return;
            await this.sendWithDeadline({ from: smtp.from, to, subject: mail.subject, html: mail.html, text: mail.text });
        } catch (e: any) {
            Logger.error(`Customer notice failed: ${e.message}`, loggerCtx);
        }
    }

    /** Customer notice from trusted HTML (kept for hosts that call it directly), in the shared layout. */
    async sendCustomerNotice(to: string, subject: string, html: string): Promise<void> {
        const mail = renderEmail({ brand: this.emailBrand(true), blocks: [{ type: 'html', html }] });
        await this.deliverCustomerMail(to, { subject, ...mail });
    }
}
