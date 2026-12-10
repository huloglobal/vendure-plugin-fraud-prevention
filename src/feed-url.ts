// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * SSRF guard for admin-entered custom feed URLs. The URL is checked when it
 * is saved, again on every redirect hop, and the addresses a host name
 * resolves to are checked at connect time (a custom `lookup`), so a public
 * name that resolves (or later re-resolves) to an internal address, a
 * bracketed IPv6 literal or a redirect to an internal host is refused.
 */
import * as dns from 'dns';
import { ipInCidr, isPublicIp } from './net-util';

export const FEED_URL_PRIVATE_MESSAGE = 'Internal / private addresses are not allowed for feed URLs.';

/** Extra ranges that embed an IPv4 address (IPv4-mapped / NAT64) or are unspecified. */
const EMBEDDED_V4 = ['::ffff:0:0/96', '64:ff9b::/96', '::/96'];

/** A resolved or literal address a feed may be fetched from. */
export function isAllowedFeedAddress(address: string): boolean {
    const a = String(address || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!a) return false;
    if (a.includes(':') && EMBEDDED_V4.some(r => { try { return ipInCidr(a, r); } catch { return false; } })) {
        // Allow only when the embedded IPv4 address is itself public.
        const m = a.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
        return !!m && isPublicIp(m[1]);
    }
    return isPublicIp(a);
}

/** True when the host part is an IP literal (IPv4 or bracketed IPv6). */
function ipLiteral(hostname: string): string | null {
    const h = hostname.replace(/^\[|\]$/g, '');
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h;
    if (h.includes(':')) return h;
    return null;
}

/** Synchronous check: http(s) only, no internal host names or IP literals. Null when fine. */
export function validateFeedUrl(url: string): string | null {
    let u: URL;
    try { u = new URL(url); } catch { return 'That doesn\'t look like a valid URL.'; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http(s) feed URLs are supported.';
    if (u.username || u.password) return 'Feed URLs must not contain credentials.';
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
        return FEED_URL_PRIVATE_MESSAGE;
    }
    const lit = ipLiteral(host);
    if (lit && !isAllowedFeedAddress(lit)) return FEED_URL_PRIVATE_MESSAGE;
    return null;
}

/** `lookup` for http(s).get that refuses internal addresses at connect time. */
export function guardedLookup(hostname: string, options: any, callback: any): void {
    if (typeof options === 'function') { callback = options; options = {}; }
    dns.lookup(hostname, { ...(options || {}), all: true }, (err: any, addresses: any) => {
        if (err) return callback(err);
        const list: Array<{ address: string; family: number }> = Array.isArray(addresses) ? addresses : [];
        if (!list.length) return callback(new Error(`No address for ${hostname}`));
        if (list.some(a => !isAllowedFeedAddress(a.address))) return callback(new Error(FEED_URL_PRIVATE_MESSAGE));
        if (options?.all) return callback(null, list);
        return callback(null, list[0].address, list[0].family);
    });
}
