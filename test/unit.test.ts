import { describe, expect, it } from 'vitest';
import { assertPublicUrl, isPrivateAddress } from '../src/address.js';
import { backoffMs } from '../src/backoff.js';
import { sign, verify } from '../src/signature.js';

describe('signature', () => {
  const now = 1_700_000_000;
  const header = sign('secret', '{"a":1}', now);
  it('accepts what it signed', () => expect(verify('secret', '{"a":1}', header, 300, now)).toBe(true));
  it('rejects a changed body', () => expect(verify('secret', '{"a":2}', header, 300, now)).toBe(false));
  it('rejects another secret', () => expect(verify('other', '{"a":1}', header, 300, now)).toBe(false));
  it('rejects an old request', () => expect(verify('secret', '{"a":1}', header, 300, now + 301)).toBe(false));
  it('rejects a malformed header', () => expect(verify('secret', '{"a":1}', 'nonsense', 300, now)).toBe(false));
});

describe('backoff', () => {
  it('doubles, between half and all of the ceiling', () => {
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 1000, () => 0))).toEqual([500, 1000, 2000, 4000]);
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 1000, () => 1))).toEqual([1000, 2000, 4000, 8000]);
  });
  it('never exceeds an hour', () => expect(backoffMs(60, 1000, () => 1)).toBe(3_600_000));
});

describe('address check', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip'])('blocks %s', (ip) => expect(isPrivateAddress(ip)).toBe(true));
  it.each(['1.1.1.1', '172.32.0.1', '2606:4700::1111'])('allows %s', (ip) => expect(isPrivateAddress(ip)).toBe(false));
  it.each(['https://127.0.0.1/x', 'https://[::1]/x', 'http://1.1.1.1/x', 'https://user:pw@1.1.1.1/', 'ftp://1.1.1.1/', 'https://2130706433/'])('refuses %s', (u) => expect(assertPublicUrl(u, false)).rejects.toThrow());
  it('accepts a public https address', () => expect(assertPublicUrl('https://1.1.1.1/hook', false)).resolves.toBeUndefined());
});
