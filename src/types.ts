// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Shared types for @huloglobal/vendure-plugin-fraud-prevention.
 *
 * The engine is signal-based: every check contributes a weighted number
 * of points; the total maps to a level via per-channel thresholds, and
 * the channel's mode decides what actually happens.
 */

import type { CardChecks } from './avs';

/**
 * off      scored in the background (shadow), nothing else happens
 * monitor  risky orders are flagged in the log
 * hold     FREE: block-level orders are refused before the charge (at the
 *          move to ArrangingPayment); risky placed orders are flagged
 * enforce  PREMIUM: hold + review-level and block-level placed orders wait
 *          in the review queue. Without premium it works as `hold`.
 */
export type FraudMode = 'off' | 'monitor' | 'hold' | 'enforce';
export const FRAUD_MODES: FraudMode[] = ['off', 'monitor', 'hold', 'enforce'];

export type RiskLevel = 'low' | 'medium' | 'review' | 'blocked';

/** One fired signal in an assessment — the audit trail's atom. */
export interface FraudSignal {
    key: string;
    label: string;
    points: number;
    detail: string;
}

export interface FraudAssessment {
    score: number;
    level: RiskLevel;
    signals: FraudSignal[];
    allowlisted: boolean;
    /** What the engine decided to do given the channel mode. 'shadow'
     *  means the order scored risky but protection was OFF, so no
     *  action was taken — surfaced to admins as a nudge to enable it. */
    action: 'allow' | 'flag' | 'hold' | 'review' | 'block' | 'shadow';
    mode: FraudMode;
    /** False when the channel was disabled/off at scoring time — the
     *  engine still scores (shadow mode) so the data is never blind. */
    protectionActive?: boolean;
}

/** Per-channel configuration row (table `fraud_config`). */
export interface FraudChannelConfig {
    channelId: number;
    channelCode?: string;
    enabled: boolean;
    mode: FraudMode;
    // Thresholds — score >= reviewThreshold => review; >= blockThreshold => blocked
    reviewThreshold: number;
    blockThreshold: number;
    // When a case is pending, hold licence-key fulfilment (host integrates)
    holdFulfilment: boolean;
    /** The channel's default currency: every value limit below is in its
     *  minor units (read from the channel, not stored). */
    currencyCode?: string;
    // Velocity limits
    maxOrdersPerIpPerHour: number;
    maxOrdersPerIpPerDay: number;
    maxOrdersPerEmailPerDay: number;
    maxDailyValuePerEmailPence: number;
    // Value limits
    maxOrderValuePence: number;
    requireEmailVerificationAbovePence: number;
    // Signals toggles
    blockDisposableEmails: boolean;
    blockVpnProxy: boolean;
    blockHighRiskCountries: boolean;
    highRiskCountries: string;
    /** Score `three_ds_failed` when 3-D Secure ran and the cardholder did
     *  not authenticate (default on). Off = the 3DS outcome is ignored. */
    enforce3dSecure: boolean;
    // Failed payments
    maxFailedPaymentsPerIpPerHour: number;
    cooldownMinutesAfterFailedPayment: number;
    /** Fetch card AVS (postcode / street) results from Stripe for orders
     *  paid through Vendure's StripePlugin. One GET per placed order,
     *  fails open. Results supplied via payment metadata or a host
     *  `avsResolver` are used regardless of this flag. */
    avsLookup: boolean;
    /** Auto-approve pending cases after N hours (0 = never). Weekend
     *  safety valve so held orders don't strand while nobody reviews. */
    autoApproveAfterHours: number;
    /** When to email the customer that their order is held:
     *  never | block (only at block level) | always (every held order). */
    notifyCustomerOnHold: 'never' | 'block' | 'always';
    /** Advertised review turnaround, used as {{reviewHours}} in templates. */
    reviewHours: number;
    /** JSON map of signal key -> points override. Empty = defaults. */
    signalWeights: Record<string, number>;
}

/** Default signal weights — overridable per channel via signalWeights. */
export const DEFAULT_WEIGHTS: Record<string, number> = {
    disposable_email: 50,
    vpn_proxy: 35,
    hosting_ip: 30,
    geo_mismatch: 30,
    email_no_mx: 45,
    identity_fanout: 45,
    gibberish_email: 10,
    country_mismatch: 10,
    returning_customer_2: -12,
    returning_customer_3plus: -25,
    blocklist_email: 60,
    blocklist_email_domain: 45,
    blocklist_ip: 55,
    blocklist_ip_range: 55,
    ip_velocity_hour: 40,
    ip_velocity_day: 30,
    ip_velocity_warm: 15,
    email_velocity_day: 35,
    email_value_day: 30,
    order_value: 25,
    high_risk_country: 40,
    failed_payments: 45,
    plus_addressing: 12,
    new_customer_high_value: 18,
    // Address verification — the issuer's verdict (AVS) is strong; a
    // typed billing/shipping postcode difference is weak on its own.
    avs_postcode_fail: 35,
    avs_address_fail: 20,
    postcode_mismatch: 8,
    // Stripe Radar's own verdict on the charge and the 3-D Secure outcome.
    radar_risk_elevated: 15,
    radar_risk_highest: 35,
    three_ds_failed: 10,
    cvc_fail: 30,
    card_country_mismatch: 15,
};

export const DEFAULT_CONFIG: Omit<FraudChannelConfig, 'channelId' | 'channelCode'> = {
    enabled: true,
    mode: 'monitor',
    reviewThreshold: 40,
    blockThreshold: 70,
    holdFulfilment: true,
    maxOrdersPerIpPerHour: 5,
    maxOrdersPerIpPerDay: 20,
    maxOrdersPerEmailPerDay: 10,
    maxDailyValuePerEmailPence: 1_000_000,
    maxOrderValuePence: 500_000,
    requireEmailVerificationAbovePence: 100_000,
    blockDisposableEmails: true,
    blockVpnProxy: false,
    blockHighRiskCountries: false,
    highRiskCountries: '',
    enforce3dSecure: true,
    maxFailedPaymentsPerIpPerHour: 3,
    cooldownMinutesAfterFailedPayment: 15,
    avsLookup: true,
    autoApproveAfterHours: 0,
    notifyCustomerOnHold: 'block',
    reviewHours: 24,
    signalWeights: {},
};

export interface FraudEmailOptions {
    /** Header and sign-off name. Default: the display name of the SMTP
     *  `from` address, else its domain. */
    storeName?: string;
    /** Accent colour (`#rgb` or `#rrggbb`) for the bar under the header and
     *  buttons. Default `#155dfc`. */
    accentColor?: string;
    /** Logo shown instead of the store name (https only). */
    logoUrl?: string;
    /** Logo width in px (16-400). Default 140. */
    logoWidth?: number;
    /** Footer or legal text under every e-mail (plain text). */
    footerText?: string;
    /** Support address shown under the sign-off of customer notices; also
     *  the `{{supportEmail}}` template variable when set. Default: the alert
     *  e-mail address from the Notifications settings (as before). */
    supportEmail?: string;
}

export interface FraudPreventionPluginOptions {
    /** Public-facing host, used in admin notification links. */
    publicBaseUrl?: string;
    /** Where fraud-alert admin emails go when no per-install setting exists. */
    defaultAdminEmail?: string;
    /** SMTP transport. Falls back to SMTP_SERVER/SMTP_PORT/SMTP_USER/
     *  SMTP_PASSWORD/SMTP_FROM env vars when omitted. */
    smtp?: {
        host: string;
        port: number;
        user: string;
        pass: string;
        from: string;
    };
    /** Look of the e-mails the plugin sends (customer held / approved /
     *  rejected notices and admin alerts). All optional. */
    email?: FraudEmailOptions;
    /** Rate limit for the public /fraud-prevention/check endpoint. */
    rateLimit?: { capacity: number; windowMs: number };
    /** Reverse proxies / load balancers (addresses or CIDRs, IPv4 or IPv6)
     *  whose forwarding headers the public /check endpoint believes. The
     *  client address is then `cf-connecting-ip` or the right-most
     *  `x-forwarded-for` hop that is not itself a trusted proxy. Unset:
     *  headers are ignored and the address is Express's `req.ip` (the
     *  host's `trust proxy` setting) or the socket address. */
    trustedProxies?: string[];
    /** Read `cf-connecting-ip` / `cf-ipcountry` from a trusted proxy.
     *  Default true (only takes effect with `trustedProxies`). */
    trustCloudflareHeader?: boolean;
    /** Prune fraud_log rows older than this many days. Default 180; 0 = keep
     *  forever. The admin Settings tab overrides it once saved there. */
    logRetentionDays?: number;
    /** ip-api.com Pro key. Overrides the key saved on the Settings tab; IP
     *  intelligence still has to be switched on there. Never the free
     *  endpoint: ip-api.com forbids commercial use of it. */
    ipApiKey?: string;
    /** Extra signals from the host, scored with the built-in ones. Called
     *  for every assessment (also the public pre-check and the pre-charge
     *  check); return [] when nothing applies. A throw is logged and
     *  ignored. Points are taken as given (signalWeights can override by
     *  key). */
    extraSignals?: (input: any, config: FraudChannelConfig) => Promise<FraudSignal[]> | FraudSignal[];
    /** Approving a review case settles (captures) the order's Authorized
     *  payments through `OrderService.settlePayment` (premium). Default true. */
    captureOnApprove?: boolean;
    /** Score every order on its move to ArrangingPayment and refuse a
     *  block-level one before the charge in hold / enforce mode. Default
     *  true. False keeps scoring after placement only. */
    preChargeCheck?: boolean;
    /** Disable the daily threat-feed sync cron (default false). */
    disableFeedSync?: boolean;
    /** Supply card checks (AVS, Radar risk level, 3DS outcome) for
     *  gateways the plugin cannot read itself. Called once per placed
     *  order with the Vendure Order (payments loaded) and the request
     *  context; return null when unknown. Takes precedence over payment
     *  metadata and the built-in Stripe lookup. */
    avsResolver?: (order: any, ctx: any) => Promise<CardChecks | null | undefined> | CardChecks | null | undefined;
    /** Rejecting a review case cancels the order through Vendure's
     *  `OrderService.cancelOrder` (Authorized payments are voided, the
     *  order moves to `Cancelled`). Default true. Set false when the host
     *  handles cancellation itself from the `case.rejected` ops event. */
    cancelOnReject?: boolean;
    /** Rejecting a review case also refunds every settled payment in full
     *  through `OrderService.refundOrder` (the payment handler's
     *  `createRefund`). Default true. Ignored when `cancelOnReject` is
     *  false. A per-case `refund: false` in the reject request overrides. */
    refundOnReject?: boolean;
}
