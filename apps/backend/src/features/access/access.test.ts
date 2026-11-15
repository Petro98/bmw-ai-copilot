import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, test } from 'vitest';
import { CostGuard, MockClaudeGateway } from '@copilot/ai-core';
import { EventEngine, defaultEngineOptions } from '@copilot/event-engine';
import type { StatusDto } from '@copilot/shared';
import { MockVehicleDataProvider, type TimerApi } from '@copilot/vehicle-core';
import { AssistantService } from '../../assistant/assistant-service';
import { assistantConfigFrom, loadConfig, type Config } from '../../config';
import { openDatabase } from '../../db/database';
import { buildApp } from '../../http/app';
import { HTTP_STATUS } from '../../http/errors';
import { createLogger } from '../../logger';
import { AlertStore } from '../../stores/alert-store';
import { DialogStore } from '../../stores/dialog-store';
import { SettingsStore } from '../../stores/settings-store';
import { TelemetryStore } from '../../stores/telemetry-store';
import { SqliteUsageStore } from '../../stores/usage-store';
import { LiveBus } from '../../vehicle/live-bus';
import { VehicleHub } from '../../vehicle/vehicle-hub';
import { DeviceStore } from '../car-link/device-store';
import { DialogFeed } from '../car-link/routes';
import {
  LoginLimiter, SESSION_COOKIE, SESSION_TTL_MS, isPrivateOrLoopbackAddress, issueSessionValue, loginAddress, readCookie,
  sameSecret, verifySessionValue,
} from './session';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = Date.UTC(2026, 10, 13, 10, 0, 0);   // 2026-11-13T10:00:00Z
const NO_TIMERS: TimerApi = { setInterval: () => null, clearInterval: () => undefined };
// Obviously fake values of the required lengths: never real credentials.
const OWNER_TOKEN = 'test-owner-token-000000000000';
const SESSION_SECRET = 'test-session-secret-00000000000000000000';

interface Rig { app: FastifyInstance; db: DatabaseSync; clock: { t: number; now(): number }; hub: VehicleHub }
const rigs: Rig[] = [];

async function rig(env: Record<string, string> = {}): Promise<Rig> {
  const config: Config = loadConfig({ LOG_LEVEL: 'silent', ...env });
  const db = openDatabase(':memory:');
  const clock = { t: START, now(): number { return this.t; } };
  const mock = new MockVehicleDataProvider({ clock, timers: NO_TIMERS, scenario: 'steady-cruise' });
  const alerts = new AlertStore(db);
  const dialog = new DialogStore(db);
  const settings = new SettingsStore(db);
  const telemetry = new TelemetryStore(db);
  const bus = new LiveBus();
  const hub = new VehicleHub({
    provider: mock, engine: new EventEngine(defaultEngineOptions()), alerts, telemetry, settings, bus, clock,
    sampleIntervalMs: MINUTE, retentionDays: 90,
  });
  const guard = new CostGuard({
    dailyUsdLimit: config.budgetDailyUsd, monthlyUsdLimit: config.budgetMonthlyUsd,
    requestsPerMinute: config.rateLimitPerMinute, clock, store: new SqliteUsageStore(db),
  });
  const feed = new DialogFeed(dialog);
  let n = 0;
  const assistant = new AssistantService({
    hub, dialog: feed, alerts, settings, telemetry, gateway: new MockClaudeGateway(), guard, clock,
    config: assistantConfigFrom(config), newId: () => `turn-${++n}`,
  });
  const app = buildApp({
    config, logger: createLogger(config), hub, bus, assistant, dialog, alerts, settings, guard, mock, clock,
    carLink: { devices: new DeviceStore(db), provider: null, feed },
  });
  await hub.start();
  await app.ready();
  const r = { app, db, clock, hub };
  rigs.push(r);
  return r;
}

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.app.close();
    await r.hub.stop();
    r.db.close();
  }
});

const PROTECTED = { OWNER_TOKEN, SESSION_SECRET };

/** Logs in and returns the `name=value` pair of the session cookie. */
async function login(app: FastifyInstance): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/session', payload: { token: OWNER_TOKEN } });
  expect(response.statusCode).toBe(204);
  const header = String(response.headers['set-cookie']);
  return header.split(';')[0];
}

describe('owner access', () => {
  test('with OWNER_TOKEN set, /api/status is 401 without a session and 200 with one; /api/health stays open', async () => {
    const { app } = await rig(PROTECTED);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);

    const refused = await app.inject({ method: 'GET', url: '/api/status' });
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
    expect(HTTP_STATUS.unauthorized).toBe(401);
    for (const url of ['/api/snapshot', '/api/alerts', '/api/dialog', '/api/settings', '/api/devices', '/api/metrics']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/api/ask', payload: { text: 'Як авто?' } })).statusCode).toBe(401);

    const response = await app.inject({ method: 'POST', url: '/api/session', payload: { token: OWNER_TOKEN } });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    const header = String(response.headers['set-cookie']);
    expect(header).toMatch(new RegExp(`^${SESSION_COOKIE}=[^;]+;`));
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', `Max-Age=${SESSION_TTL_MS / 1000}`]) {
      expect(header.split('; ')).toContain(attribute);
    }
    const cookie = header.split(';')[0];
    const ok = await app.inject({ method: 'GET', url: '/api/status', headers: { cookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<StatusDto>().vehicle.source).toBe('mock');

    // A changed signature or another cookie is not a session.
    const [expires, nonce, mac] = cookie.slice(SESSION_COOKIE.length + 1).split('.');
    const tampered = `${SESSION_COOKIE}=${expires}.${nonce}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`;
    expect((await app.inject({ method: 'GET', url: '/api/status', headers: { cookie: tampered } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/status', headers: { cookie: 'other=1' } })).statusCode).toBe(401);

    // DELETE /api/session clears the cookie.
    const out = await app.inject({ method: 'DELETE', url: '/api/session', headers: { cookie } });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(new RegExp(`^${SESSION_COOKIE}=; .*Max-Age=0`));
  });

  test('a session ends after 30 days', async () => {
    const r = await rig(PROTECTED);
    const cookie = await login(r.app);
    r.clock.t += SESSION_TTL_MS - SECOND;
    expect((await r.app.inject({ method: 'GET', url: '/api/status', headers: { cookie } })).statusCode).toBe(200);
    r.clock.t += 2 * SECOND;
    expect((await r.app.inject({ method: 'GET', url: '/api/status', headers: { cookie } })).statusCode).toBe(401);
  });

  test('a wrong token is 401 and five in a minute lock that address out', async () => {
    const r = await rig(PROTECTED);
    const attempt = (token: string, remoteAddress = '192.0.2.10') =>
      r.app.inject({ method: 'POST', url: '/api/session', payload: { token }, remoteAddress });

    for (let i = 0; i < 5; i++) {
      const wrong = await attempt(`wrong-token-${i}-0000000000000000`);
      expect(wrong.statusCode).toBe(401);
      expect(wrong.headers['set-cookie']).toBeUndefined();
    }
    // Locked: even the right token is refused for a minute, from that address only.
    const locked = await attempt(OWNER_TOKEN);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe('rate-limited');
    expect(locked.headers['set-cookie']).toBeUndefined();
    expect((await attempt(OWNER_TOKEN, '192.0.2.11')).statusCode).toBe(204);

    // X-Forwarded-For is not trusted: a forged header does not escape the lock.
    const forged = await r.app.inject({
      method: 'POST', url: '/api/session', payload: { token: OWNER_TOKEN }, remoteAddress: '192.0.2.10',
      headers: { 'x-forwarded-for': '198.51.100.7' },
    });
    expect(forged.statusCode).toBe(429);

    r.clock.t += MINUTE + SECOND;
    expect((await attempt(OWNER_TOKEN)).statusCode).toBe(204);
  });

  test('malformed login bodies are 400 and never reach the comparison', async () => {
    const { app } = await rig(PROTECTED);
    for (const payload of [{}, { token: 42 }, { token: '' }, { token: 'x'.repeat(600) }]) {
      const response = await app.inject({ method: 'POST', url: '/api/session', payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('validation');
    }
  });

  test('with no OWNER_TOKEN the API is open (Plan 1 behaviour) and logging in sets no cookie', async () => {
    const { app } = await rig();
    expect((await app.inject({ method: 'GET', url: '/api/status' })).statusCode).toBe(200);
    const response = await app.inject({ method: 'POST', url: '/api/session', payload: { token: 'anything' } });
    expect(response.statusCode).toBe(204);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  test('with no OWNER_TOKEN a request whose Host is not a loopback name is refused (DNS rebinding)', async () => {
    const { app } = await rig();
    for (const host of ['evil.example', 'evil.example:3000', '192.0.2.5:3000', '127.0.0.1.evil.example', 'localhost.evil.example']) {
      const response = await app.inject({ method: 'GET', url: '/api/dialog', headers: { host } });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: { code: 'validation', message: expect.any(String) } });
      expect(response.body).not.toContain('evil');
    }
    const asked = await app.inject({ method: 'POST', url: '/api/ask', payload: { text: 'Як авто?' }, headers: { host: 'evil.example:3000' } });
    expect(asked.statusCode).toBe(400);
    for (const host of ['localhost', 'localhost:3000', '127.0.0.1:3000', '127.0.0.2', '[::1]:3000', 'LOCALHOST:4200']) {
      expect((await app.inject({ method: 'GET', url: '/api/status', headers: { host } })).statusCode).toBe(200);
    }
  });

  test('with OWNER_TOKEN set the Host header is not checked (the session cookie is bound to the real host)', async () => {
    const { app } = await rig(PROTECTED);
    expect((await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'copilot.example' } })).statusCode).toBe(200);
  });

  test('device registration needs the owner session', async () => {
    const { app } = await rig(PROTECTED);
    const device = { deviceId: 'test-device-000000000001', secret: 'f'.repeat(64), label: 'Головний блок' };
    expect((await app.inject({ method: 'POST', url: '/api/devices', payload: device })).statusCode).toBe(401);
    const cookie = await login(app);
    const created = await app.inject({ method: 'POST', url: '/api/devices', payload: device, headers: { cookie } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ deviceId: device.deviceId, label: 'Головний блок', createdAt: START, lastSeenAt: null });
  });
});

describe('sign-in lock-out behind the bundled nginx (TRUST_PROXY_REAL_IP)', () => {
  // Documentation and private addresses only (RFC 5737, RFC 3849, RFC 1918): never a real visitor's.
  const NGINX_PEER = '172.18.0.3';   // the panel container on a Compose bridge network
  const wrongToken = (i: number): string => `wrong-token-${i}-0000000000000000`;
  const signIn = (r: Rig, token: string, remoteAddress: string, realIp?: string) =>
    r.app.inject({
      method: 'POST', url: '/api/session', payload: { token }, remoteAddress,
      headers: realIp === undefined ? {} : { 'x-real-ip': realIp },
    });
  /** Five wrong tokens from `remoteAddress`, the n-th one naming realIps[n % length] in X-Real-IP. */
  async function fiveWrong(r: Rig, remoteAddress: string, realIps: (string | undefined)[]): Promise<void> {
    for (let i = 0; i < 5; i++) {
      expect((await signIn(r, wrongToken(i), remoteAddress, realIps[i % realIps.length])).statusCode).toBe(401);
    }
  }
  const ROTATING = ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4', '198.51.100.5'];

  test('with the setting off X-Real-IP changes nothing: the lock-out keys on the socket peer', async () => {
    const r = await rig(PROTECTED);
    await fiveWrong(r, NGINX_PEER, ROTATING);
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER, '192.0.2.44')).statusCode).toBe(429);
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER)).statusCode).toBe(429);
    expect((await signIn(r, OWNER_TOKEN, '172.18.0.4', ROTATING[0])).statusCode).toBe(204);
  });

  test('with it on, five wrong tokens from one X-Real-IP lock only that address; the owner elsewhere still signs in', async () => {
    const r = await rig({ ...PROTECTED, TRUST_PROXY_REAL_IP: '1' });
    await fiveWrong(r, NGINX_PEER, ['198.51.100.20']);
    const locked = await signIn(r, OWNER_TOKEN, NGINX_PEER, '198.51.100.20');
    expect(locked.statusCode).toBe(429);
    expect(locked.headers['set-cookie']).toBeUndefined();
    const owner = await signIn(r, OWNER_TOKEN, NGINX_PEER, '192.0.2.44');
    expect(owner.statusCode).toBe(204);
    expect(String(owner.headers['set-cookie'])).toMatch(new RegExp(`^${SESSION_COOKIE}=`));

    // IPv6 clients, an IPv4-mapped peer (a dual-stack listener) and a loopback peer behave the same.
    await fiveWrong(r, '::ffff:172.18.0.3', ['2001:db8::20']);
    expect((await signIn(r, OWNER_TOKEN, '::ffff:172.18.0.3', '2001:db8::20')).statusCode).toBe(429);
    expect((await signIn(r, OWNER_TOKEN, '127.0.0.1', '2001:db8::21')).statusCode).toBe(204);

    // The lock still lasts one minute.
    r.clock.t += MINUTE + SECOND;
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER, '198.51.100.20')).statusCode).toBe(204);
  });

  test('with it on, a public peer sending X-Real-IP is keyed by its socket address', async () => {
    const r = await rig({ ...PROTECTED, TRUST_PROXY_REAL_IP: 'true' });
    await fiveWrong(r, '203.0.113.5', ROTATING);
    // Rotating the header does not escape the lock...
    expect((await signIn(r, OWNER_TOKEN, '203.0.113.5', '192.0.2.44')).statusCode).toBe(429);
    // ...and the addresses it named were not charged.
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER, ROTATING[0])).statusCode).toBe(204);
    expect((await signIn(r, OWNER_TOKEN, '203.0.113.6', '203.0.113.5')).statusCode).toBe(204);
  });

  test('with it on, a malformed X-Real-IP falls back to the socket address', async () => {
    const r = await rig({ ...PROTECTED, TRUST_PROXY_REAL_IP: '1' });
    const malformed = ['not-an-ip', '198.51.100.7, 203.0.113.9', '999.1.1.1', 'fe80::1%eth0', `2001:db8::${'0:'.repeat(30)}1`];
    await fiveWrong(r, NGINX_PEER, malformed);
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER, 'unknown')).statusCode).toBe(429);
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER)).statusCode).toBe(429);
    // A well-formed address through the same peer is its own key.
    expect((await signIn(r, OWNER_TOKEN, NGINX_PEER, '198.51.100.7')).statusCode).toBe(204);
  });
});

describe('configuration', () => {
  test('with no OWNER_TOKEN a non-loopback HOST is a startup error', () => {
    expect(() => loadConfig({ HOST: '0.0.0.0' })).toThrow(/OWNER_TOKEN/);
    expect(() => loadConfig({ HOST: '192.0.2.5' })).toThrow(/HOST/);
    for (const host of ['127.0.0.1', '127.0.0.2', '::1', 'localhost']) {
      expect(loadConfig({ HOST: host }).host).toBe(host);
    }
    expect(loadConfig({ HOST: '0.0.0.0', ...PROTECTED })).toMatchObject({
      host: '0.0.0.0', ownerToken: OWNER_TOKEN, sessionSecret: SESSION_SECRET,
    });
  });

  test('OWNER_TOKEN needs a SESSION_SECRET of 32 characters; errors name the variable, never the value', () => {
    const messageOf = (env: Record<string, string>): string => {
      try {
        loadConfig(env);
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    };
    const missing = messageOf({ OWNER_TOKEN });
    expect(missing).toContain('SESSION_SECRET');
    expect(missing).not.toContain(OWNER_TOKEN);
    const short = messageOf({ OWNER_TOKEN, SESSION_SECRET: 'short-secret-value' });
    expect(short).toContain('SESSION_SECRET');
    expect(short).not.toContain('short-secret-value');
    const shortToken = messageOf({ OWNER_TOKEN: 'short-token-value', SESSION_SECRET });
    expect(shortToken).toContain('OWNER_TOKEN');
    expect(shortToken).not.toContain('short-token-value');
    expect(shortToken).not.toContain(SESSION_SECRET);
    expect(loadConfig({ VEHICLE_SOURCE: 'car' }).vehicleSource).toBe('car');
  });
});

describe('session primitives', () => {
  test('a session value verifies only with its secret, unaltered and unexpired', () => {
    const value = issueSessionValue(SESSION_SECRET, START);
    expect(verifySessionValue(value, SESSION_SECRET, START)).toBe(true);
    expect(verifySessionValue(value, SESSION_SECRET, START + SESSION_TTL_MS - 1)).toBe(true);
    expect(verifySessionValue(value, SESSION_SECRET, START + SESSION_TTL_MS)).toBe(false);
    expect(verifySessionValue(value, `${SESSION_SECRET}x`, START)).toBe(false);
    const [expires, nonce, mac] = value.split('.');
    expect(verifySessionValue(`${Number(expires) + 1}.${nonce}.${mac}`, SESSION_SECRET, START)).toBe(false);
    expect(verifySessionValue(`${expires}.${nonce}.${mac.slice(0, 10)}`, SESSION_SECRET, START)).toBe(false);
    for (const junk of ['', '.', '..', 'a.b.c', `${expires}.${nonce}`]) expect(verifySessionValue(junk, SESSION_SECRET, START)).toBe(false);
  });

  test('cookies are read by name; secrets compare by content', () => {
    expect(readCookie('a=1; copilot_session=abc; b=2', SESSION_COOKIE)).toBe('abc');
    expect(readCookie('a=1', SESSION_COOKIE)).toBeNull();
    expect(readCookie(undefined, SESSION_COOKIE)).toBeNull();
    expect(sameSecret(OWNER_TOKEN, OWNER_TOKEN)).toBe(true);
    expect(sameSecret(`${OWNER_TOKEN}0`, OWNER_TOKEN)).toBe(false);
    expect(sameSecret('', OWNER_TOKEN)).toBe(false);
  });

  test('private and loopback peers are recognised, IPv4-mapped ones included; nothing else is', () => {
    for (const address of [
      '127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '172.16.0.0', '172.18.0.3', '172.31.255.255',
      '192.168.0.1', '192.168.255.255', '::1', 'fc00::1', 'fd12:3456:789a::1', '::ffff:172.18.0.3', '::ffff:127.0.0.1',
    ]) expect(isPrivateOrLoopbackAddress(address), address).toBe(true);
    for (const address of [
      '172.15.255.255', '172.32.0.0', '192.169.0.1', '11.0.0.1', '198.51.100.7', '203.0.113.5', '::ffff:203.0.113.5',
      'fe80::1', 'fbff::1', '2001:db8::1', '::', '0.0.0.0', 'unknown', '', 'localhost',
    ]) expect(isPrivateOrLoopbackAddress(address), address).toBe(false);
  });

  test('the lock-out address is X-Real-IP only when trusted, from a private or loopback peer, and an IP literal', () => {
    expect(loginAddress('203.0.113.5', '198.51.100.1', false)).toBe('203.0.113.5');
    expect(loginAddress('172.18.0.3', '198.51.100.1', false)).toBe('172.18.0.3');
    expect(loginAddress('172.18.0.3', '198.51.100.1', true)).toBe('198.51.100.1');
    expect(loginAddress('::ffff:172.18.0.3', '2001:db8::1', true)).toBe('2001:db8::1');
    expect(loginAddress('127.0.0.1', '198.51.100.1', true)).toBe('198.51.100.1');
    expect(loginAddress('203.0.113.5', '198.51.100.1', true)).toBe('203.0.113.5');
    expect(loginAddress('172.18.0.3', undefined, true)).toBe('172.18.0.3');
    expect(loginAddress('172.18.0.3', ['198.51.100.1', '198.51.100.2'], true)).toBe('172.18.0.3');
    for (const junk of ['', 'unknown', ' 198.51.100.1', '198.51.100.1, 198.51.100.2', '256.0.0.1', 'fe80::1%eth0', 'x'.repeat(4096)]) {
      expect(loginAddress('172.18.0.3', junk, true), junk.slice(0, 40)).toBe('172.18.0.3');
    }
    expect(loginAddress(undefined, '198.51.100.1', true)).toBe('unknown');
    expect(loginAddress(undefined, '198.51.100.1', false)).toBe('unknown');
  });

  test('the login limiter stays bounded', () => {
    const limiter = new LoginLimiter({ maxTracked: 10 });
    for (let i = 0; i < 100; i++) limiter.recordFailure(`198.51.100.${i}`, START);
    expect(limiter.size()).toBeLessThanOrEqual(10);
  });
});
