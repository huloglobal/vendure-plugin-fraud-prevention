// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import * as http from 'http';
import { guardedLookup, isAllowedFeedAddress, validateFeedUrl } from './feed-url';

describe('custom feed URL SSRF guard', () => {
    it('accepts public http(s) URLs', () => {
        expect(validateFeedUrl('https://www.spamhaus.org/drop/drop.txt')).toBeNull();
        expect(validateFeedUrl('http://8.8.8.8/list.txt')).toBeNull();
    });
    it('rejects internal literals the old check missed', () => {
        for (const u of [
            'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[fd00::1]/',
            'http://100.64.0.1/', 'http://0.0.0.0/', 'http://2130706433/', 'http://0x7f.1/', 'http://127.1/',
            'http://localhost./', 'http://metadata.google.internal/', 'http://169.254.169.254/latest/',
        ]) expect(validateFeedUrl(u), u).not.toBeNull();
    });
    it('rejects non-http schemes and credentials', () => {
        expect(validateFeedUrl('file:///etc/passwd')).not.toBeNull();
        expect(validateFeedUrl('https://u:p@example.com/')).not.toBeNull();
    });
    it('classifies resolved addresses', () => {
        expect(isAllowedFeedAddress('93.184.216.34')).toBe(true);
        expect(isAllowedFeedAddress('2606:4700::1111')).toBe(true);
        expect(isAllowedFeedAddress('10.0.0.5')).toBe(false);
        expect(isAllowedFeedAddress('::ffff:10.0.0.5')).toBe(false);
        expect(isAllowedFeedAddress('::1')).toBe(false);
    });
    it('refuses a host name that resolves to loopback at connect time', async () => {
        const err = await new Promise<any>(resolve => {
            guardedLookup('localhost', {}, (e: any) => resolve(e));
        });
        expect(String(err?.message)).toMatch(/not allowed/);
    });
    it('blocks a real request to a loopback server through the lookup hook', async () => {
        const server = http.createServer((_q, r) => r.end('secret')).listen(0, '127.0.0.1');
        await new Promise(r => server.once('listening', r));
        const port = (server.address() as any).port;
        const err = await new Promise<any>(resolve => {
            http.get(`http://localhost:${port}/`, { lookup: guardedLookup as any }, res => { res.resume(); resolve(null); })
                .on('error', resolve);
        });
        server.close();
        expect(String(err?.message)).toMatch(/not allowed/);
    });
});
