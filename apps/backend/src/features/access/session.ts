import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

/** The owner's session cookie. Its value never appears in a response body, a log line or an error message. */
export const SESSION_COOKIE = 'copilot_session';
/** A session lasts 30 days (Plan 2 Task 7). */
export const SESSION_TTL_MS = 30 * 86_400_000;

const NONCE_BYTES = 16;
const MAC_BYTES = 32;
const MAX_COOKIE_CHARS = 256;

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function mac(secret: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

/**
 * A new session value `<expiresAt>.<nonce>.<mac>`: an HMAC-SHA256 with SESSION_SECRET over the expiry and a random
 * nonce. The server keeps no session table; rotating SESSION_SECRET ends every session.
 */
export function issueSessionValue(secret: string, now: number, nonce: Buffer = randomBytes(NONCE_BYTES)): string {
  const payload = `${now + SESSION_TTL_MS}.${base64url(nonce)}`;
  return `${payload}.${base64url(mac(secret, payload))}`;
}

/** True when `value` was issued with `secret`, is unaltered and has not expired at `now`. The MAC compare is constant-time. */
export function verifySessionValue(value: string, secret: string, now: number): boolean {
  if (typeof value !== 'string' || value.length > MAX_COOKIE_CHARS) return false;
  const parts = value.split('.');
  if (parts.length !== 3) return false;
  const [expires, nonce, given] = parts;
  if (!/^\d{1,15}$/.test(expires) || !/^[A-Za-z0-9_-]{1,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(given)) return false;
  const expected = mac(secret, `${expires}.${nonce}`);
  const received = Buffer.from(given, 'base64url');
  if (received.length !== MAC_BYTES || !timingSafeEqual(received, expected)) return false;
  const expiresAt = Number(expires);
  // Unexpired, and not issued further ahead than one lifetime (a clock that jumped back would otherwise extend it).
  return now < expiresAt && expiresAt - now <= SESSION_TTL_MS;
}

const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Strict';

/** The Set-Cookie header that starts a session. */
export function sessionSetCookie(value: string): string {
  return `${SESSION_COOKIE}=${value}; ${COOKIE_ATTRIBUTES}; Max-Age=${SESSION_TTL_MS / 1000}`;
}

/** The Set-Cookie header that ends a session. */
export function sessionClearCookie(): string {
  return `${SESSION_COOKIE}=; ${COOKIE_ATTRIBUTES}; Max-Age=0`;
}

/** The value of cookie `name` in a Cookie header, or null. */
export function readCookie(header: string | string[] | undefined, name: string): string | null {
  if (typeof header !== 'string' || header.length > 8192) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

/** SHA-256 of a secret: equal-length buffers for timingSafeEqual whatever was typed. */
export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time comparison of a given secret with the expected one (both hashed first, so lengths match). */
export function sameSecret(given: string, expected: string): boolean {
  return timingSafeEqual(sha256(given), sha256(expected)) && given.length > 0;
}

/**
 * Loopback and private ranges: 127.0.0.0/8 and ::1, RFC 1918 for IPv4, RFC 4193 unique-local fc00::/7 for IPv6. The
 * bundled nginx reaches the backend from one of them (a Docker network); the same list is `set_real_ip_from` in
 * apps/companion/nginx.conf. BlockList checks an IPv4-mapped IPv6 peer (::ffff:a.b.c.d, as a dual-stack listener
 * reports it) as its IPv4 address.
 */
const PRIVATE_OR_LOOPBACK = new BlockList();
PRIVATE_OR_LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_OR_LOOPBACK.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_OR_LOOPBACK.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_OR_LOOPBACK.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_OR_LOOPBACK.addAddress('::1', 'ipv6');
PRIVATE_OR_LOOPBACK.addSubnet('fc00::', 7, 'ipv6');

/** True for an IP literal in a loopback or private range (see PRIVATE_OR_LOOPBACK); false for anything else. */
export function isPrivateOrLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && PRIVATE_OR_LOOPBACK.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** Hex digits, dots and colons only: no zone id, no list, no spaces. 45 characters is the longest IPv6 text form. */
const IP_LITERAL = /^[0-9A-Fa-f.:]{2,45}$/;

/**
 * The address the sign-in lock-out counts against. Normally the socket's peer. With TRUST_PROXY_REAL_IP on, and only
 * when that peer is loopback or private (the bundled nginx, which overwrites X-Real-IP with the client it sees), it is
 * the X-Real-IP value instead, provided that is a single IP literal; anything else falls back to the peer, so a
 * client that reaches the backend directly cannot choose its key. X-Forwarded-For is never read. Used for the
 * lock-out key only: never for access decisions, logs or responses.
 */
export function loginAddress(peer: string | undefined, realIp: string | string[] | undefined, trustRealIp: boolean): string {
  const socket = typeof peer === 'string' && peer !== '' ? peer : 'unknown';
  if (!trustRealIp || !isPrivateOrLoopbackAddress(socket)) return socket;
  if (typeof realIp !== 'string' || !IP_LITERAL.test(realIp) || isIP(realIp) === 0) return socket;
  return realIp;
}

export interface LoginLimiterOptions { maxFailures?: number; windowMs?: number; lockMs?: number; maxTracked?: number }

interface Entry { windowStart: number; failures: number; lockedUntil: number }

/**
 * Wrong owner tokens per remote address: `maxFailures` (5) within `windowMs` (1 min) lock that address out for
 * `lockMs` (1 min). The address comes from loginAddress: the socket's peer unless TRUST_PROXY_REAL_IP lets the bundled
 * nginx name the client (otherwise every visitor behind a reverse proxy shares the proxy's address).
 * At most `maxTracked` addresses are remembered; the oldest entry goes first.
 */
export class LoginLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockMs: number;
  private readonly maxTracked: number;
  private readonly entries = new Map<string, Entry>();

  constructor(options: LoginLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 60_000;
    this.lockMs = options.lockMs ?? 60_000;
    this.maxTracked = options.maxTracked ?? 1000;
  }

  isLocked(address: string, now: number): boolean {
    const entry = this.entries.get(address);
    return entry !== undefined && now < entry.lockedUntil;
  }

  recordFailure(address: string, now: number): void {
    let entry = this.entries.get(address);
    if (!entry || now - entry.windowStart >= this.windowMs || now < entry.windowStart) {
      this.entries.delete(address);
      entry = { windowStart: now, failures: 0, lockedUntil: entry && now < entry.lockedUntil ? entry.lockedUntil : 0 };
    }
    entry.failures++;
    if (entry.failures >= this.maxFailures) entry.lockedUntil = now + this.lockMs;
    this.entries.set(address, entry);
    this.prune(now);
  }

  reset(address: string): void {
    this.entries.delete(address);
  }

  size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    if (this.entries.size <= this.maxTracked) return;
    for (const [address, entry] of this.entries) {
      if (now - entry.windowStart >= this.windowMs && now >= entry.lockedUntil) this.entries.delete(address);
    }
    // Map order is insertion order: drop the oldest until the bound holds.
    for (const address of this.entries.keys()) {
      if (this.entries.size <= this.maxTracked) break;
      this.entries.delete(address);
    }
  }
}
