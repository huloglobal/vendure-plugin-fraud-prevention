// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Delete, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Ctx, Permission, RequestContext } from '@vendure/core';
import { RateLimiter, performSelfUpdate, selfUpdateEnv, evalInstanceId, describeLicence, formatStat, isAdminApiSession } from '@huloglobal/vendure-licence-sdk';

import { BUY_URL, FraudPreventionService, PREMIUM_FEATURES } from './fraud-prevention.service';
import { parseRiskLevel, parseThreeDsAuthenticated } from './avs';
import { FraudPreventionPlugin, getOptions } from './plugin';
import { clientIpFromRequest, fromTrustedProxy } from './net-util';
import { CUSTOM_FEED_PRESETS, FRAUD_SOURCES } from './fraud-sources';
import { FraudChannelConfig } from './types';
import { formatMinor } from './money';
import { clampTake, maskNotificationSecrets, unmaskNotificationSecrets, validateNotificationConfig, validateTemplateSave } from './admin-input';

/** Admin surface requires a logged-in admin with catalog permissions —
 *  same convention as the rest of the HULO suite. Returns true when the
 *  request was rejected (response already sent). */
function licenceRequired(res: Response, message: string) {
    return res.status(402).json({ error: 'licence_required', message, buyUrl: BUY_URL });
}

function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateCatalog] : [Permission.ReadCatalog];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

@Controller('fraud-prevention')
export class FraudPreventionController {
    // The documented `rateLimit` option (default 60 / min per client address).
    private limiter = new RateLimiter({
        capacity: getOptions().rateLimit?.capacity ?? 60,
        windowMs: getOptions().rateLimit?.windowMs ?? 60_000,
    });

    constructor(private service: FraudPreventionService) {}

    // ── Public: storefront pre-check (rate limited) ────────────────────
    @Post('check')
    async check(@Req() req: Request, @Res() res: Response, @Body() body: any) {
        // The caller's own address, never one it chooses: forwarding headers
        // count only from a configured trusted proxy (see clientIpFromRequest).
        const ipOpts = { trustedProxies: getOptions().trustedProxies, trustCloudflareHeader: getOptions().trustCloudflareHeader };
        const ip = clientIpFromRequest(req as any, ipOpts);
        if (!this.limiter.allow(`check:${ip || 'unknown'}`)) {
            return res.status(429).json({ error: 'rate_limited' });
        }
        this.service.noteIgnoredForwarding(req as any, ipOpts);
        const channelId = Number(body?.channelId);
        const cfCountry = ipOpts.trustCloudflareHeader !== false && fromTrustedProxy(req as any, ipOpts)
            ? String(req.headers['cf-ipcountry'] || '') : '';
        const country = String(body?.countryCode || cfCountry || '').trim().toUpperCase();
        const value = Number(body?.orderValuePence || 0);
        const assessment = await this.service.assess({
            channelId: Number.isFinite(channelId) && channelId > 0 ? channelId : 1,
            ip: ip || undefined,
            email: typeof body?.email === 'string' ? body.email.slice(0, 320) : undefined,
            orderValuePence: Number.isFinite(value) && value > 0 ? value : 0,
            countryCode: /^[A-Z]{2}$/.test(country) ? country : undefined,
            dryRun: true,
            // Only signals about the caller's own attempt: no allowlist, e-mail
            // lists, e-mail spend/velocity or customer history.
            publicCheck: true,
        });
        // Public shape stays minimal — no signal internals for attackers to
        // probe. Explicit 200: a risk check is a read, not a 201 "create"
        // (Nest's default status for a POST handler).
        // Not allowed = what the pre-charge check would refuse: block level in hold or enforce mode.
        return res.status(200).json({
            allowed: !(assessment.level === 'blocked' && (assessment.action === 'block' || assessment.action === 'hold')),
            riskLevel: assessment.level,
        });
    }

    // ── Admin: meta (version + update banner) ──────────────────────────
    @Get('meta')
    async meta(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const updater = FraudPreventionPlugin.getUpdateChecker();
        const licence = FraudPreventionPlugin.getLicenceStatus();
        return res.json({
            name: FraudPreventionPlugin.getPackageName(),
            version: FraudPreventionPlugin.getPackageVersion(),
            update: updater ? updater.getStatus() : null,
            selfUpdate: selfUpdateEnv(),
            licensed: !!licence?.valid,
            licence: describeLicence(licence),
            licenceMessage: licence?.valid ? '' : (licence?.message || 'No licence key configured'),
            tier: licence?.valid ? 'paid' : (FraudPreventionPlugin.getEvalState()?.active ? 'trial' : 'free'),
            eval: FraudPreventionPlugin.getEvalState(),
            // Lifecycle sentence (trial/key about to end), what the free tier loses, and the
            // top 30-day figures — the banner shows "So far: …" from these.
            notice: this.service.lifecycleNotice(),
            premiumFeatures: PREMIUM_FEATURES,
            recentStats: await this.service.recentStats().catch(() => []),
        });
    }

    // ── Admin: setup checklist, dashboard widget, weekly report ────────
    /** Real checks (mode, enforce, alert email, feed sync, first case) for the
     *  card at the top of the Overview tab; the same items feed the digest tips. */
    @Get('setup')
    async setup(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        // Premium (licence or evaluation): without it the checklist is empty and the card is hidden.
        const premium = FraudPreventionPlugin.hasPremiumAccess();
        return res.json({ ...(await this.service.setupChecklist(premium)), premium });
    }

    /** Light payload for the admin dashboard widget: three 7-day figures. */
    @Get('widget')
    async widget(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const to = new Date();
        const s = await this.service.usageStats(new Date(to.getTime() - 7 * 86_400_000), to);
        return res.json({
            tier: this.service.effectiveTier(),
            notice: this.service.lifecycleNotice(),
            stats: [
                { label: 'Orders risk-scored', value: formatStat({ key: 'ordersAssessed', label: '', value: s.ordersAssessed }) },
                { label: 'Risky orders intercepted', value: formatStat({ key: 'ordersHeld', label: '', value: s.ordersHeld + s.ordersBlocked }) },
                { label: 'Value intercepted', value: formatMinor(s.riskyValuePence, (await this.service.defaultCurrency()) || 'GBP') },
            ],
            route: '/extensions/fraud-prevention',
        });
    }

    @Get('digest/settings')
    async digestSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const settings = await this.service.digestSettings();
        if (!settings) return res.status(503).json({ error: 'digest-unavailable' });
        // `premium` false: the report is not sent (it resumes, with these settings, under a licence).
        return res.json({ ...settings, premium: FraudPreventionPlugin.hasPremiumAccess() });
    }

    @Post('digest/settings')
    async saveDigestSettings(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const patch: { enabled?: boolean; recipient?: string | null } = {};
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
        if (body && 'recipient' in body) patch.recipient = body.recipient === null ? null : String(body.recipient || '').slice(0, 320);
        try {
            const settings = await this.service.updateDigestSettings(patch);
            if (!settings) return res.status(503).json({ error: 'digest-unavailable' });
            return res.json(settings);
        } catch (e: any) {
            return res.status(400).json({ error: 'bad-request', message: e?.message || 'Invalid settings' });
        }
    }

    /** Send this week's report now to `to` (or the configured/default recipient). */
    @Post('digest/send-test')
    async digestSendTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (!FraudPreventionPlugin.hasPremiumAccess()) return licenceRequired(res, 'The weekly report needs a licence or the evaluation.');
        const to = String(body?.to || '').trim().slice(0, 320) || undefined;
        if (to && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(to)) {
            return res.status(400).json({ error: 'bad-request', message: 'Enter a valid email address' });
        }
        const r = await this.service.sendDigestNow(to);
        if (!r) return res.status(503).json({ error: 'digest-unavailable' });
        return res.status(200).json({ sent: r.sent, to: r.to, reason: r.reason, subject: r.preview.subject });
    }

    /** This week's report as HTML, for the "Preview" button. */
    @Get('digest/preview')
    async digestPreview(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!FraudPreventionPlugin.hasPremiumAccess()) return licenceRequired(res, 'The weekly report needs a licence or the evaluation.');
        const mail = await this.service.previewDigest();
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        return res.send(mail.html);
    }

    /** One-click in-app update (owner-approved feature): installs a
     *  registry-verified version of THIS plugin via the host's package
     *  manager and restarts under the process supervisor. Admin-only;
     *  package name is hard-coded; HULO_SELF_UPDATE=off disables. */
    @Post('update/run')
    async updateRun(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const updater = FraudPreventionPlugin.getUpdateChecker();
        const target = String(body?.version || updater?.getStatus()?.latest || '').trim();
        if (!target) return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await performSelfUpdate({ packageName: FraudPreventionPlugin.getPackageName(), targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Admin-UI licence activation: paste the key from the purchase
     *  email, verified with exactly the boot-time checks, applied
     *  immediately (no .env edit, no redeploy) and persisted. */
    @Post('licence/activate')
    async licenceActivate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const key = String(body?.key || '').trim();
        if (!key) return res.status(400).json({ licensed: false, message: 'Paste your licence key first.' });
        const status = FraudPreventionPlugin.activateRuntimeLicence(key);
        if (!status.valid) return res.status(400).json({ licensed: false, message: status.message || 'Invalid licence key.' });
        await this.service.saveStoredLicenceKey(key);
        return res.json({ licensed: true, message: status.message });
    }

    /** Remove an admin-activated key (env-configured keys are unaffected). */
    @Post('licence/deactivate')
    async licenceDeactivate(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        await this.service.clearStoredLicenceKey();
        FraudPreventionPlugin.deactivateRuntimeLicence();
        return res.json({ licensed: false });
    }

    /** Buy-from-admin: mint a claim token and return the HULO buy-page
     *  URL. Once checkout completes the licence server binds the claim to
     *  the minted key and `licence/claim-status` installs it — no email
     *  round-trip, no .env edit, no restart. */
    @Post('licence/purchase-link')
    async licencePurchaseLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const plan = (['monthly', 'annual', 'lifetime'].includes(String(body?.plan)) ? String(body.plan) : 'annual') as 'monthly' | 'annual' | 'lifetime';
        try {
            const r = await this.purchaseClaimClient().createPurchaseLink(plan, String(body?.email || '').trim() || undefined);
            return res.json({ url: r.url, state: 'pending' });
        } catch (e: any) {
            return res.status(500).json({ message: e?.message || 'Could not start the purchase — try again shortly.' });
        }
    }

    /** Poll target for the admin page while a purchase is pending; with
     *  `?check=1` it asks the licence server right now and installs the
     *  key if it is ready. Installed claims are re-checked daily so a
     *  renewed subscription key lands automatically too. */
    @Get('licence/claim-status')
    async licenceClaimStatus(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('check') check?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const client = this.purchaseClaimClient();
        const st = check ? await client.checkNow() : await client.status();
        return res.json({ ...st, licensed: FraudPreventionPlugin.isLicensed() });
    }

    /** Stripe billing portal (update card, cancel, switch plan) for the
     *  subscription behind this install's licence. Ownership is proven by
     *  the buy-from-admin claim or by the stored licence key itself. */
    @Post('licence/portal-link')
    async licencePortalLink(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        let storedKey: string | null = null;
        try { storedKey = await this.service.loadStoredLicenceKey(); } catch { storedKey = null; }
        const url = await this.purchaseClaimClient().billingPortalUrl(storedKey);
        if (!url) return res.status(404).json({ message: 'No billing portal is available for this licence (lifetime and master licences have nothing to manage; for a key set via the environment, reply to your receipt email for a portal link).' });
        return res.json({ url });
    }

    /** Buy-from-admin auto-install client (hooks live here so the service
     *  never has to import the plugin class). */
    private purchaseClaimClient() {
        return this.service.initPurchaseClaim({
            packageName: FraudPreventionPlugin.getPackageName(),
            instanceId: () => evalInstanceId(),
            onLicence: async (key: string) => {
                const status = FraudPreventionPlugin.activateRuntimeLicence(key);
                if (!status.valid) return false;
                await this.service.saveStoredLicenceKey(key);
                return true;
            },
        });
    }

    async onApplicationBootstrap() {
        await this.purchaseClaimClient().resume().catch(() => undefined);
    }

    /** Admin opt-in: "email me before my evaluation ends". Proxied
     *  server-to-server to the HULO licence server, which sends a
     *  welcome email and runs the reminder drip. Explicit consent only. */
    @Post('eval/remind-me')
    async evalRemindMe(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const email = String(body?.email || '').trim().slice(0, 320);
        const instanceId = FraudPreventionPlugin.getEvalInstanceId();
        if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email) || !instanceId) return res.status(400).json({ error: 'bad-request' });
        try {
            const base = (process.env.HULO_LICENCE_EVAL_URL || 'https://elite.charity/licence/eval/register').replace(/\/register$/, '');
            const resp = await fetch(`${base}/lead`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ plugin: FraudPreventionPlugin.getPackageName(), instanceId, email }),
                signal: AbortSignal.timeout(8_000),
            });
            if (!resp.ok) return res.status(502).json({ error: 'upstream', status: resp.status });
            // Remembered as the weekly report's last-resort recipient.
            await this.service.getPrefs().set('eval.leadEmail', email.toLowerCase());
            return res.json({ ok: true });
        } catch {
            return res.status(502).json({ error: 'unreachable' });
        }
    }

    // ── Admin: config ──────────────────────────────────────────────────
    @Get('config')
    async getConfig(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.getAllConfigs());
    }

    @Post('config')
    async saveConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: { configs: FraudChannelConfig[] }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        let saved = 0;
        for (const cfg of body.configs || []) {
            await this.service.saveConfig(cfg);
            saved++;
        }
        return res.json({ success: true, saved });
    }

    // ── Admin: overview stats ──────────────────────────────────────────
    @Get('stats')
    async stats(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('days') days?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.stats(Number(days || 7)));
    }

    // ── Admin: activity log ────────────────────────────────────────────
    @Get('log')
    async log(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('level') level?: string, @Query('action') action?: string,
        @Query('signal') signal?: string, @Query('take') take?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.log({ level, action, signal, take: clampTake(take) }));
    }

    // ── Admin: review queue ────────────────────────────────────────────
    @Get('cases')
    async cases(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('status') status?: string, @Query('signal') signal?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.listCases(status || undefined, signal || undefined));
    }

    @Post('cases/:id/approve')
    async approve(
        @Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string,
        @Body() body: { notes?: string; notifyCustomer?: boolean; capture?: boolean },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        // `capture: false` releases the order without settling an authorised payment.
        const result = await this.service.resolveCase(Number(id), 'approved', body?.notes,
            { capture: body?.capture === undefined ? undefined : !!body.capture });
        if (result.ok && result.caseRow?.email) {
            const notif = await this.service.getNotificationConfig();
            // Per-case override wins; otherwise the settings default.
            const notify = body?.notifyCustomer !== undefined ? !!body.notifyCustomer : !!notif.notifyOnApproval;
            if (notify) {
                await this.service.sendCustomerTemplate(
                    Number(result.caseRow.channelId), 'approved', result.caseRow.email,
                    { orderCode: result.caseRow.orderCode },
                );
            }
            await this.service.notifyOps({
                event: 'case.approved',
                text: `✅ Fraud case approved — order ${result.caseRow.orderCode || ''} released${notify ? '' : ' (customer not notified)'}`,
                orderCode: result.caseRow.orderCode,
            });
        }
        return res.json(result);
    }

    @Post('cases/:id/reject')
    async reject(
        @Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string,
        @Body() body: { notes?: string; notifyCustomer?: boolean; blocklistIdentity?: boolean; cancel?: boolean; refund?: boolean },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        // `cancel` / `refund` override the plugin's cancelOnReject /
        // refundOnReject defaults for this one case.
        const result = await this.service.resolveCase(Number(id), 'rejected', body?.notes, {
            cancel: body?.cancel === undefined ? undefined : !!body.cancel,
            refund: body?.refund === undefined ? undefined : !!body.refund,
        });
        if (result.ok && result.caseRow) {
            const notif = await this.service.getNotificationConfig();
            const notify = body?.notifyCustomer !== undefined ? !!body.notifyCustomer : !!notif.notifyOnRejection;
            if (notify && result.caseRow.email) {
                await this.service.sendCustomerTemplate(
                    Number(result.caseRow.channelId), 'rejected', result.caseRow.email,
                    { orderCode: result.caseRow.orderCode },
                );
            }
            const doBlock = body?.blocklistIdentity !== undefined ? !!body.blocklistIdentity : !!notif.blocklistOnReject;
            let blocked: string[] = [];
            if (doBlock) {
                blocked = await this.service.blocklistCaseIdentity(result.caseRow, Number(id));
            }
            const refunded = (result.refunds || []).reduce((n, r) => n + r.amount, 0);
            const outcome = result.cancelled
                ? ` cancelled${refunded ? ` and refunded ${(refunded / 100).toFixed(2)}` : ''}`
                : ' (not cancelled — see warnings)';
            await this.service.notifyOps({
                event: 'case.rejected',
                text: `🚫 Fraud case rejected — order ${result.caseRow.orderCode || ''}${outcome}` +
                    `${notify ? '' : ' (customer not notified)'}${blocked.length ? ` — identity blocklisted (${blocked.join(', ')})` : ''}` +
                    `${result.warnings?.length ? ` — warnings: ${result.warnings.join('; ')}` : ''}`,
                orderCode: result.caseRow.orderCode,
            });
            return res.json({ ...result, blocklisted: blocked });
        }
        return res.json(result);
    }

    // ── Admin: simulate (dry-run, full signal breakdown) ───────────────
    @Post('simulate')
    async simulate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const assessment = await this.service.assess({
            channelId: Number(body.channelId || 1),
            ip: body.ip || undefined,
            email: body.email || undefined,
            orderValuePence: Number(body.orderValuePence || 0),
            countryCode: body.countryCode || undefined,
            shippingCountryCode: body.shippingCountryCode || undefined,
            billingPostalCode: body.billingPostalCode || undefined,
            shippingPostalCode: body.shippingPostalCode || undefined,
            avs: (body.avsPostalCode || body.avsLine1 || body.radarRiskLevel || body.threeDsAuthenticated !== undefined)
                ? {
                    postalCode: body.avsPostalCode || undefined,
                    line1: body.avsLine1 || undefined,
                    riskLevel: parseRiskLevel(body.radarRiskLevel) || undefined,
                    threeDsAuthenticated: parseThreeDsAuthenticated(body.threeDsAuthenticated) ?? undefined,
                    source: 'simulated',
                }
                : undefined,
            isReturningCustomer: body.isReturningCustomer,
            dryRun: true,
        });
        // A dry run is a read — explicit 200 rather than Nest's POST default 201.
        return res.status(200).json(assessment);
    }

    // ── Admin: customer dossier (Lookup tab) ───────────────────────────
    @Get('customer-profile')
    async customerProfile(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('email') email?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!email) return res.status(400).json({ error: 'email required' });
        return res.json(await this.service.customerProfile(email));
    }

    // ── Admin: customer message templates ──────────────────────────────
    @Get('templates')
    async getTemplates(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.getTemplates(Number(channelId || 1)));
    }

    @Post('templates')
    async saveTemplates(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Body() body: { channelId: number; kind: string; subject: string; body: string; reset?: boolean },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const err = validateTemplateSave(body);
        if (err) return res.status(400).json({ error: 'bad-request', message: err });
        const channelId = Number(body.channelId);
        if (body.reset) {
            await this.service.resetTemplate(channelId, body.kind as any);
        } else {
            await this.service.saveTemplate(channelId, body.kind as any, String(body.subject).trim(), String(body.body));
        }
        return res.json({ success: true });
    }

    /** The message exactly as it would be sent (shared layout, sample order values), with its plain-text version. */
    @Post('templates/preview')
    async previewTemplate(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Body() body: { subject: string; body: string; channelId?: number; kind?: string },
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const kind = (['held', 'approved', 'rejected'].includes(String(body?.kind)) ? body.kind : 'held') as 'held' | 'approved' | 'rejected';
        const channelId = Number(body?.channelId) > 0 ? Number(body.channelId) : 1;
        const mail = await this.service.renderCustomerMessage(
            channelId, kind,
            { subject: String(body?.subject ?? '').slice(0, 500), body: String(body?.body ?? '').slice(0, 50_000) },
            { orderCode: 'DEMO12345678', firstName: 'Sam' },
        );
        return res.status(200).json(mail);
    }

    // ── Admin: lists ───────────────────────────────────────────────────
    @Get('lists/sources')
    async sources(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(Object.entries(FRAUD_SOURCES).map(([key, s]) => ({ key, ...s })));
    }

    @Get('lists/status')
    async listStatus(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.listStatus());
    }

    @Get('lists/:list')
    async listEntries(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('list') list: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (list !== 'whitelist' && list !== 'blocklist') return res.status(400).json({ error: 'bad list' });
        return res.json(await this.service.listEntries(list));
    }

    @Post('lists/:list')
    async addEntry(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Param('list') list: string, @Body() body: { type: string; value: string; note?: string },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (list !== 'whitelist' && list !== 'blocklist') return res.status(400).json({ error: 'bad list' });
        try {
            await this.service.addEntry(list, String(body?.type || ''), String(body?.value || ''), body?.note);
        } catch (e: any) {
            return res.status(400).json({ error: 'bad_entry', message: e?.message || 'Invalid entry' });
        }
        return res.json({ success: true });
    }

    @Delete('lists/:list/:id')
    async removeEntry(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('list') list: string, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (list !== 'whitelist' && list !== 'blocklist') return res.status(400).json({ error: 'bad list' });
        await this.service.removeEntry(list, Number(id));
        return res.json({ success: true });
    }

    /** Fraud panel on the admin order-detail page. */
    @Get('order-assessment/:orderId')
    async orderAssessment(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('orderId') orderId: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const id = Number(orderId);
        if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'bad-order-id' });
        return res.json(await this.service.orderAssessment(id));
    }

    // ── Custom feeds (user-defined threat-list URLs) ───────────────────
    /** Curated well-known feeds for one-click adding in the UI. */
    @Get('feeds/presets')
    async feedPresets(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(CUSTOM_FEED_PRESETS);
    }

    @Get('feeds/custom')
    async customFeeds(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.listCustomFeeds());
    }

    @Post('feeds/custom')
    async addCustomFeed(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Body() body: { name: string; url: string; listType: string },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (!FraudPreventionPlugin.hasPremiumAccess()) {
            return res.status(402).json({ error: 'licence_required', message: 'Custom feeds require a licence.', buyUrl: BUY_URL });
        }
        const result = await this.service.addCustomFeed(body.name, body.url, body.listType);
        return res.status(result.ok ? 200 : 400).json(result);
    }

    @Post('feeds/custom/:id')
    async updateCustomFeed(
        @Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string,
        @Body() body: { name?: string; url?: string; listType?: string; enabled?: boolean; sync?: boolean },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (body?.sync) {
            if (!FraudPreventionPlugin.hasPremiumAccess()) {
                return res.status(402).json({ error: 'licence_required', message: 'Feed sync requires a licence.', buyUrl: BUY_URL });
            }
            return res.json(await this.service.syncCustomFeed(Number(id)));
        }
        const result = await this.service.updateCustomFeed(Number(id), body);
        return res.status(result.ok ? 200 : 400).json(result);
    }

    @Delete('feeds/custom/:id')
    async removeCustomFeed(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        await this.service.removeCustomFeed(Number(id));
        return res.json({ ok: true });
    }

    @Post('lists/sync')
    async sync(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: { sourceKey?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (!FraudPreventionPlugin.hasPremiumAccess()) {
            return res.status(402).json({
                error: 'licence_required',
                message: 'Threat-feed sync requires a licence — https://huloglobal.com/vendure-plugins/fraud-prevention/',
                buyUrl: BUY_URL,
            });
        }
        if (body?.sourceKey) return res.json(await this.service.syncSource(body.sourceKey));
        return res.json(await this.service.syncAll());
    }

    // ── Admin: install-wide settings (IP intelligence, log retention) ──
    @Get('settings')
    async getSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.getGeneralSettings());
    }

    /** { ipIntelEnabled?, ipIntelKey? (string sets, '' or null clears), logRetentionDays? } — the key is never echoed back. */
    @Post('settings')
    async saveSettings(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const patch: { ipIntelEnabled?: boolean; ipIntelKey?: string | null; logRetentionDays?: number | null } = {};
        if (typeof body?.ipIntelEnabled === 'boolean') patch.ipIntelEnabled = body.ipIntelEnabled;
        if (body && 'ipIntelKey' in body) patch.ipIntelKey = body.ipIntelKey === null ? null : String(body.ipIntelKey ?? '').slice(0, 200);
        if (body && 'logRetentionDays' in body) patch.logRetentionDays = body.logRetentionDays === null ? null : Number(body.logRetentionDays);
        try {
            return res.status(200).json(await this.service.saveGeneralSettings(patch));
        } catch (e: any) {
            return res.status(400).json({ error: 'bad-request', message: e?.message || 'Invalid settings' });
        }
    }

    // ── Admin: misconfigured-proxy notice ──────────────────────────────
    @Get('proxy-hint')
    async proxyHint(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json({ hint: await this.service.proxyHint(getOptions().trustedProxies || []) });
    }

    @Post('proxy-hint/dismiss')
    async dismissProxyHint(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        await this.service.dismissProxyHint(getOptions().trustedProxies || []);
        return res.status(200).json({ ok: true });
    }

    // ── Admin: risk column on the orders list ──────────────────────────
    @Get('order-risk')
    async orderRisk(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('ids') ids?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const list = String(ids || '').split(',').map(v => Number(v.trim())).filter(n => Number.isInteger(n) && n > 0).slice(0, 100);
        res.setHeader('cache-control', 'private, no-store');
        return res.json(await this.service.orderRisk(list));
    }

    // ── Admin: HTTP fulfilment gate (premium) ──────────────────────────
    /** { orderId, assessed, held, caseStatus, releasable } — release only when `releasable`. */
    @Get('gate/:orderId')
    async gate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('orderId') orderId: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!FraudPreventionPlugin.hasPremiumAccess()) return licenceRequired(res, 'The HTTP fulfilment gate needs a licence or the evaluation.');
        const id = Number(orderId);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad-order-id' });
        res.setHeader('cache-control', 'private, no-store');
        return res.json(await this.service.fulfilmentGate(id));
    }

    /** Order ids that must not be fulfilled (pending with Hold fulfilment on, or rejected). */
    @Get('held')
    async held(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!FraudPreventionPlugin.hasPremiumAccess()) return licenceRequired(res, 'The HTTP fulfilment gate needs a licence or the evaluation.');
        res.setHeader('cache-control', 'private, no-store');
        return res.json({ orderIds: await this.service.heldOrderIds() });
    }

    // ── Admin: notifications ───────────────────────────────────────────
    @Get('notification-config')
    async getNotif(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        // Webhook URLs, the bot token and the signing secret are credentials: never sent back.
        res.setHeader('cache-control', 'private, no-store');
        return res.json(maskNotificationSecrets(await this.service.getNotificationConfig()));
    }

    @Post('notification-config')
    async saveNotif(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const current = await this.service.getNotificationConfig();
        const err = validateNotificationConfig(body);
        if (err) return res.status(400).json({ error: 'bad-request', message: err });
        await this.service.saveNotificationConfig(unmaskNotificationSecrets(body || {}, current));
        return res.json({ success: true });
    }
}
