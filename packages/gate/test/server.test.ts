import fs from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessCode, WEEK_MS } from '../src/access';
import { APPS, type App } from '../src/apps';
import { privateCaching, withoutCookie } from '../src/proxy';
import { createGate, safeNext } from '../src/server';
import { StateStore } from '../src/state';

const WED = Date.UTC(2026, 11, 30, 20);
const HOME = 'yeackbot.com';
const ITINERARY = 'itinerary.yeackbot.com';
const PROPER = 'properthought.mysteriumcaedis.com';
const PAGE = { accept: 'text/html,application/xhtml+xml' };

let dir: string;
let store: StateStore;
let now: number;
let gate: Server;
let upstream: Server;
let seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[];
let respond: (req: IncomingMessage, res: http.ServerResponse) => void;
let offline: Set<string>;

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}
function call(host: string, target: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const port = (gate.address() as AddressInfo).port;
    const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: target, headers: { host, ...o.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (c: string) => (body += c)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject).end(o.body);
  });
}
const signIn = (host: string, code: string, next = '/', headers: Record<string, string> = {}) =>
  call(host, '/_gate/signin', {
    method: 'POST',
    headers: { origin: `https://${host}`, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ code, next }).toString(),
  });
const cookieOf = (r: Reply) => r.headers['set-cookie']![0]!.split(';')[0]!;
const session = async (host = HOME) => cookieOf(await signIn(host, accessCode(store.read(), now)));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
  store = new StateStore(dir);
  now = WED;
  seen = [];
  offline = new Set();
  respond = (_req, res) => void res.setHeader('content-type', 'text/plain').end('from the app');
  upstream = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (c: string) => (body += c)).on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      respond(req, res);
    });
  });
  const port = await listen(upstream);
  const apps: App[] = APPS.map((a) => ({ ...a, port }));
  gate = createGate({ apps, store, now: () => now, isOnline: async (a) => !offline.has(a.id), limits: { perVisitor: 3, overall: 6 } });
  await listen(gate);
});
afterEach(async () => {
  await Promise.all([gate, upstream].map((s) => new Promise((r) => (s.close(r), s.closeAllConnections()))));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('without the code', () => {
  it.each([
    [HOME, '/', 'yeackbot.com'],
    [HOME, '/today', 'Yeackbot'],
    [PROPER, '/registry', 'Proper Thought'],
  ])('%s%s asks for it', async (host, target, title) => {
    const r = await call(host, target, { headers: PAGE });
    expect(r.status).toBe(401);
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.body).toContain(`<h1>${title}</h1>`);
    expect(r.body).toContain(`name="next" value="${target}"`);
    expect(seen).toEqual([]);
  });

  it('answers API calls and files with a JSON 401 in the app’s own shape', async () => {
    const yb = await call(HOME, '/api/v1/today', { headers: { accept: 'application/json' } });
    expect([yb.status, JSON.parse(yb.body)]).toEqual([401, { error: { code: 'AUTH_REQUIRED', message: 'Enter the access code.' } }]);
    const pt = await call(PROPER, '/api/v1/registry');
    expect([pt.status, JSON.parse(pt.body)]).toEqual([401, { error: 'Enter the access code.' }]);
    for (const [host, p] of [[PROPER, '/figures/dog-A.svg'], [HOME, '/sw.js']] as const) expect((await call(host, p)).status).toBe(401);
    expect((await call(PROPER, '/api/v1/subjects', { method: 'POST', headers: PAGE, body: '{}' })).status).toBe(401);
    expect(seen).toEqual([]);
  });

  it('lets through only the listed install files', async () => {
    for (const [host, p] of [[HOME, '/healthz'], [HOME, '/icons/icon-192.png'], [HOME, '/manifest.webmanifest'], [PROPER, '/favicon.svg']] as const) {
      expect((await call(host, p)).status).toBe(200);
    }
    seen = [];
    for (const [host, p] of [
      [HOME, '/icons/../api/v1/people'],
      [HOME, '/icons/%2e%2e/api/v1/people'],
      [HOME, '//icons/icon.svg'],
      [HOME, '/healthz/x'],
      [PROPER, '/favicon.svg/../api/v1/registry'],
      [PROPER, '/api/v1/registry?x=/favicon.svg'],
    ] as const) {
      expect([p, (await call(host, p)).status]).toEqual([p, 401]);
    }
    expect(seen).toEqual([]);
  });

  it('knows no other hosts, but answers the local health check', async () => {
    for (const host of ['evil.example', ITINERARY]) expect((await call(host, '/', { headers: PAGE })).status).toBe(404); // Itinerary has its own route
    expect((await call('127.0.0.1:4350', '/')).status).toBe(404);
    expect((await call('127.0.0.1:4350', '/healthz')).body).toBe('{"ok":true}');
    expect(seen).toEqual([]);
  });

  it('serves its own style and icons', async () => {
    const css = await call(PROPER, '/_gate/gate.css');
    expect([css.status, css.headers['content-type']]).toEqual([200, 'text/css; charset=utf-8']);
    for (const a of APPS) expect((await call(HOME, `/_gate/icons/${a.id}.svg`)).headers['content-type']).toBe('image/svg+xml');
    expect((await call(HOME, '/_gate/../package.json')).status).toBe(404);
  });
});

describe('signing in', () => {
  it('the code opens the page the visitor asked for, until the week turns', async () => {
    const r = await signIn(HOME, accessCode(store.read(), now), '/people?tab=a');
    expect([r.status, r.headers.location]).toEqual([303, '/people?tab=a']);
    const set = r.headers['set-cookie']![0]!;
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${(Date.UTC(2027, 0, 4, 11) - WED) / 1000}`]) expect(set).toContain(part);
    expect(set).not.toContain('Domain'); // stays on this host

    const headers = { ...PAGE, cookie: cookieOf(r) };
    expect((await call(HOME, '/people', { headers })).body).toBe('from the app');
    now += WEEK_MS;
    expect((await call(HOME, '/people', { headers })).status).toBe(401);
    expect((await signIn(HOME, accessCode(store.read(), WED))).status).toBe(401);
    expect((await signIn(HOME, accessCode(store.read(), now))).status).toBe(303);
  });

  it('a rotation signs everyone out at once', async () => {
    const headers = { ...PAGE, cookie: await session() };
    new StateStore(dir).rotate();
    expect((await call(HOME, '/', { headers })).status).toBe(401);
  });

  it('a wrong code says so and keeps the destination', async () => {
    const r = await signIn(PROPER, 'maple', '/registry');
    expect(r.status).toBe(401);
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(r.body).toContain('That code didn’t work.');
    expect(r.body).toContain('name="next" value="/registry"');
  });

  it('limits wrong codes per visitor, then overall; even the right code waits', async () => {
    const from = (ip: string) => ({ 'cf-connecting-ip': ip });
    for (let i = 0; i < 3; i++) expect((await signIn(HOME, 'x', '/', from('192.0.2.1'))).status).toBe(401);
    const blocked = await signIn(HOME, accessCode(store.read(), now), '/', from('192.0.2.1'));
    expect([blocked.status, blocked.headers['retry-after']]).toEqual([429, '900']);
    expect((await signIn(HOME, accessCode(store.read(), now), '/', from('192.0.2.2'))).status).toBe(303);
    for (let i = 0; i < 3; i++) await signIn(PROPER, 'x', '/', from(`192.0.2.${10 + i}`));
    expect((await signIn(HOME, accessCode(store.read(), now), '/', from('192.0.2.99'))).status).toBe(429);
    now += 15 * 60_000;
    expect((await signIn(HOME, accessCode(store.read(), now), '/', from('192.0.2.1'))).status).toBe(303);
  });

  it('refuses forms from other sites and oversized ones', async () => {
    const code = accessCode(store.read(), now);
    expect((await signIn(HOME, code, '/', { origin: 'https://evil.example' })).status).toBe(403);
    expect((await signIn(HOME, code, '/', { origin: 'null' })).status).toBe(403);
    expect((await signIn(HOME, code, '/', { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await signIn(HOME, code, '/', { origin: 'null', 'sec-fetch-site': 'same-origin' })).status).toBe(303);
    expect((await signIn(HOME, 'x'.repeat(9000))).status).toBe(413);
  });

  it('never sends the visitor off the site afterwards', () => {
    for (const bad of [null, '', 'https://evil.example/', '//evil.example', '/\\evil.example', '/a\\b', '/a b', '/\tx', '/_gate/enter', 'today']) expect(safeNext(bad)).toBe('/');
    for (const ok of ['/', '/today', '/p/abc?tab=x#y', '/a//b']) expect(safeNext(ok)).toBe(ok);
  });

  it('escapes what it prints back', async () => {
    const r = await call(HOME, '/x"><script>alert(1)</script>', { headers: PAGE });
    expect(r.body).not.toContain('<script');
  });
});

describe('the splash page', () => {
  it('has a tile per app and marks the ones that are down', async () => {
    offline.add('properthought');
    const r = await call(HOME, '/', { headers: { ...PAGE, cookie: await session() } });
    expect(r.status).toBe(200);
    expect([...r.body.matchAll(/href="\/_gate\/open\/(\w+)"/g)].map((m) => m[1])).toEqual(['yeackbot', 'itinerary', 'properthought']);
    expect(r.body.match(/Offline/g)).toHaveLength(1);
    expect(seen).toEqual([]);
  });

  it('is only the home page: other hosts and paths go to their app', async () => {
    const cookie = await session();
    expect((await call(PROPER, '/', { headers: { ...PAGE, cookie } })).body).toBe('from the app');
    expect((await call(HOME, '/today', { headers: { ...PAGE, cookie } })).body).toBe('from the app');
  });

  it('tiles open the app: Itinerary at its own address, Proper Thought with a one-time pass', async () => {
    const cookie = await session();
    const open = (id: string) => call(HOME, `/_gate/open/${id}`, { headers: { cookie } });
    expect((await open('yeackbot')).headers.location).toBe('/today');
    expect((await open('itinerary')).headers.location).toBe('https://itinerary.yeackbot.com/');
    const to = new URL((await open('properthought')).headers.location!);
    expect([to.host, to.pathname]).toEqual([PROPER, '/_gate/enter']);

    const entered = await call(PROPER, to.pathname + to.search);
    expect([entered.status, entered.headers.location]).toEqual([302, '/']);
    expect((await call(PROPER, '/', { headers: { ...PAGE, cookie: cookieOf(entered) } })).body).toBe('from the app');
    const again = await call(PROPER, to.pathname + to.search);
    expect(again.headers['set-cookie']).toBeUndefined();
    expect((await call(HOME, '/_gate/open/properthought')).headers.location).toBe('/');
    expect((await call(HOME, '/_gate/open/nope', { headers: { cookie } })).status).toBe(404);
  });
});

describe('passing requests on', () => {
  it('sends the request as it came, minus the gate’s cookie', async () => {
    const cookie = `a=1; ${await session()}; CF_Authorization=jwt`;
    const r = await call(HOME, '/api/v1/ask?q=a%20b', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'cf-access-jwt-assertion': 'jwt', 'cf-connecting-ip': '192.0.2.5', 'x-forwarded-proto': 'https' },
      body: '{"q":1}',
    });
    expect(r.status).toBe(200);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/v1/ask?q=a%20b', body: '{"q":1}' });
    expect(seen[0]!.headers).toMatchObject({ host: HOME, cookie: 'a=1; CF_Authorization=jwt', 'cf-access-jwt-assertion': 'jwt', 'cf-connecting-ip': '192.0.2.5', 'x-forwarded-proto': 'https' });
  });

  it('keeps status, cookies and redirects, and stops shared caches from storing', async () => {
    respond = (_req, res) => void res.writeHead(302, { location: 'https://tickets.example/', 'set-cookie': ['x=1', 'y=2'], 'cache-control': 'public, max-age=300' }).end();
    const r = await call(HOME, '/go/abc', { headers: { cookie: await session() } });
    expect([r.status, r.headers.location, r.headers['set-cookie'], r.headers['cache-control']]).toEqual([302, 'https://tickets.example/', ['x=1', 'y=2'], 'private, max-age=300']);
  });

  it('streams: the first part arrives before the app has finished', async () => {
    let finish = () => {};
    respond = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: one\n\n');
      finish = () => res.end('data: two\n\n');
    };
    const cookie = await session();
    const parts = await new Promise<string[]>((resolve, reject) => {
      const got: string[] = [];
      http
        .get({ host: '127.0.0.1', port: (gate.address() as AddressInfo).port, path: '/api/v1/ask', headers: { host: HOME, cookie } }, (res) => {
          res.setEncoding('utf8').on('data', (c: string) => (got.push(c), got.length === 1 && finish())).on('end', () => resolve(got));
        })
        .on('error', reject);
    });
    expect(parts).toEqual(['data: one\n\n', 'data: two\n\n']);
  });

  it('shows an offline page when the app is down', async () => {
    const cookie = await session();
    await new Promise((r) => (upstream.close(r), upstream.closeAllConnections()));
    const page = await call(PROPER, '/', { headers: { ...PAGE, cookie } });
    expect(page.status).toBe(502);
    expect(page.body).toContain('Proper Thought Is Offline');
    const api = await call(HOME, '/api/v1/today', { headers: { cookie } });
    expect(JSON.parse(api.body)).toEqual({ error: { code: 'OFFLINE', message: 'Yeackbot is offline.' } });
    upstream = http.createServer(); // for afterEach
    await listen(upstream);
  });

  it('header helpers', () => {
    expect(withoutCookie('yb_gate=x', 'yb_gate')).toBeUndefined();
    expect(withoutCookie(undefined, 'yb_gate')).toBeUndefined();
    expect(withoutCookie('yb_gate2=k; yb_gate=x;b=2', 'yb_gate')).toBe('yb_gate2=k; b=2');
    expect(privateCaching(undefined)).toBe('private');
    expect(privateCaching('no-store')).toBe('no-store');
    expect(privateCaching('public, s-maxage=9, max-age=31536000, immutable')).toBe('private, max-age=31536000, immutable');
  });
});
