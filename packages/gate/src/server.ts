/**
 * The front door of yeackbot.com and Proper Thought. Every request to them lands here; without this week's session
 * it gets the access code page (or a JSON 401), with it the request goes on to the app.
 *
 *   /                      on the home host: the splash page (every other path there is the Yeackbot app)
 *   /_gate/signin          POST the code → session cookie → back to where the visitor was going
 *   /_gate/open/<app>      a tile: to the app, with a one-minute pass when it's gated on another host
 *   /_gate/enter?pass=…    the other end of that pass
 *   /_gate/gate.css, /_gate/icons/*  this page's own files
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { codeMatches, issuePass, issueSession, isSession, PassChecker, weekEndsAt } from './access';
import { HOME_ID, type App } from './apps';
import { Limiter, visitorKey } from './limiter';
import { codePage, offlinePage, splashPage } from './pages';
import { proxy } from './proxy';
import type { StateStore } from './state';

export const COOKIE = 'yb_gate';
const PUBLIC_DIR = path.resolve(import.meta.dirname, '../public');
const TYPES: Record<string, string> = { '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const FIFTEEN_MIN = 15 * 60_000;
const MAX_FORM_BYTES = 8 * 1024;

export interface GateOptions {
  apps: readonly App[];
  store: StateStore;
  /** 'https' in production; local testing runs on plain http with the port in the address. */
  scheme?: 'https' | 'http';
  port?: number;
  now?: () => number;
  /** Is the app's port answering? (the "Offline" label) */
  isOnline?: (app: App) => Promise<boolean>;
  limits?: { perVisitor: number; overall: number };
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** A path on this site, or "/": never another origin. */
export function safeNext(next: string | null): string {
  if (!next || !/^\/(?![/\\])[^\\\x00-\x20\x7f]*$/.test(next) || next.startsWith('/_gate/')) return '/';
  return new URL(next, 'http://site.invalid').host === 'site.invalid' ? next : '/';
}

/** Our forms only post to their own site. */
function isSameOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  try {
    return new URL(req.headers.origin ?? '').host === req.headers.host;
  } catch {
    return false;
  }
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function portAnswers(app: App): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: app.port, timeout: 500 });
    const done = (up: boolean) => (socket.destroy(), resolve(up));
    socket.on('connect', () => done(true)).on('timeout', () => done(false)).on('error', () => done(false));
  });
}

function loadFiles() {
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const name of fs.readdirSync(PUBLIC_DIR, { recursive: true, encoding: 'utf8' })) {
    const type = TYPES[path.extname(name)];
    if (type) files.set(`/_gate/${name.split(path.sep).join('/')}`, { body: fs.readFileSync(path.join(PUBLIC_DIR, name)), type });
  }
  return files;
}

export function createGate(o: GateOptions): Server {
  const now = o.now ?? Date.now;
  const scheme = o.scheme ?? 'https';
  const isOnline = o.isOnline ?? portAnswers;
  const home = o.apps.find((a) => a.id === HOME_ID)!;
  const byHost = new Map(o.apps.filter((a) => !a.ownCode).map((a) => [a.host, a]));
  const files = loadFiles();
  const css = createHash('sha256').update(files.get('/_gate/gate.css')!.body).digest('hex').slice(0, 12);
  const passes = new PassChecker();
  const limits = o.limits ?? { perVisitor: 10, overall: 500 };
  const perVisitor = new Limiter(limits.perVisitor, FIFTEEN_MIN);
  const overall = new Limiter(limits.overall, FIFTEEN_MIN);
  // Locally, an app with its own code answers on its own port, as it does behind its own tunnel route.
  const originOf = (a: App) => `${scheme}://${a.host}${o.port ? `:${a.ownCode ? a.port : o.port}` : ''}`;

  function ownHeaders(res: ServerResponse): void {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    // Not 'no-referrer': browsers then send "Origin: null" with the form.
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    if (scheme === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }

  function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }
  const html = (res: ServerResponse, status: number, body: string) => send(res, status, 'text/html; charset=utf-8', body);
  const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
  const redirect = (res: ServerResponse, status: 302 | 303, to: string) => void res.writeHead(status, { Location: to }).end();
  const appError = (app: App, code: string, message: string) => ({ error: app.errorObjects ? { code, message } : message });

  /** For this host only (no Domain): the cookie never travels to the other apps. */
  function signIn(res: ServerResponse): void {
    const maxAge = Math.max(1, Math.floor((weekEndsAt(now()) - now()) / 1000));
    const secure = scheme === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${issueSession(o.store.read(), now())}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`);
  }

  const titleFor = (app: App, next: string) => (app === home && next === '/' ? 'yeackbot.com' : app.name);
  const askForCode = (res: ServerResponse, app: App, next: string, status = 401, error = '') =>
    html(res, status, codePage(app, titleFor(app, next), next, error, css));

  const wantsPage = (req: IncomingMessage) => (req.method === 'GET' || req.method === 'HEAD') && (req.headers.accept ?? '').includes('text/html');

  async function handleSignIn(req: IncomingMessage, res: ServerResponse, app: App): Promise<void> {
    if (!isSameOrigin(req)) return json(res, 403, appError(app, 'CROSS_SITE', 'Cross-site request refused.'));
    const form = await readForm(req);
    if (!form) return json(res, 413, appError(app, 'TOO_LARGE', 'Request too large.'));
    const next = safeNext(form.get('next'));
    // Only cloudflared and this Mac can reach the port, and Cloudflare sets this header itself.
    const visitor = visitorKey(String(req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress ?? ''));
    const wait = Math.max(perVisitor.blockedFor(visitor, now()), overall.blockedFor('all', now()));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      return askForCode(res, app, next, 429, `Too many tries. Try again in ${Math.ceil(wait / 60)} min.`);
    }
    if (!codeMatches(o.store.read(), form.get('code') ?? '', now())) {
      perVisitor.hit(visitor, now());
      overall.hit('all', now());
      return askForCode(res, app, next, 401, 'That code didn’t work.');
    }
    perVisitor.reset(visitor);
    signIn(res);
    redirect(res, 303, next);
  }

  async function handleOwn(req: IncomingMessage, res: ServerResponse, app: App, url: URL, signedIn: boolean): Promise<void> {
    const get = req.method === 'GET' || req.method === 'HEAD';
    const p = url.pathname;
    const file = files.get(p);
    if (get && file) {
      if (p !== '/_gate/gate.css' || url.searchParams.get('v') === css) res.setHeader('Cache-Control', 'public, max-age=86400, no-transform');
      return send(res, 200, file.type, file.body);
    }
    if (p === '/_gate/signin') return req.method === 'POST' ? handleSignIn(req, res, app) : redirect(res, 302, '/');
    if (get && p === '/_gate/enter') {
      if (passes.redeem(o.store.read(), app.id, url.searchParams.get('pass') ?? undefined, now())) signIn(res);
      return redirect(res, 302, app.start); // a stale pass lands on the code page
    }
    const target = get && o.apps.find((a) => p === `/_gate/open/${a.id}`);
    if (target) {
      if (!signedIn) return redirect(res, 302, '/');
      if (target === app) return redirect(res, 302, target.start);
      const to = target.ownCode ? target.start : `/_gate/enter?pass=${issuePass(o.store.read(), target.id, now())}`;
      return redirect(res, 302, originOf(target) + to);
    }
    json(res, 404, appError(app, 'NOT_FOUND', 'Not found.'));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const app = byHost.get((req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase());
    const target = req.url ?? '/';
    if (!app || !target.startsWith('/')) {
      ownHeaders(res);
      // scripts/service.sh asks on 127.0.0.1 whether the gate is up.
      return target === '/healthz' ? json(res, 200, { ok: true }) : json(res, 404, { error: 'Not found.' });
    }
    // The path as sent (no ".." folding): the app gets exactly what was checked here.
    const rawPath = target.split('?', 1)[0]!;
    const signedIn = isSession(o.store.read(), readCookie(req, COOKIE), now());

    if (rawPath.startsWith('/_gate/')) {
      ownHeaders(res);
      return handleOwn(req, res, app, new URL(target, originOf(app)), signedIn);
    }
    const isPublic = app.publicPath?.test(rawPath) ?? false;
    if (!signedIn && !isPublic) {
      ownHeaders(res);
      if (wantsPage(req)) return askForCode(res, app, safeNext(target));
      return json(res, 401, appError(app, 'AUTH_REQUIRED', 'Enter the access code.'));
    }
    if (app === home && rawPath === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      ownHeaders(res);
      const tiles = await Promise.all(o.apps.map(async (a) => ({ app: a, online: await isOnline(a) })));
      return html(res, 200, splashPage(tiles, home.id, css));
    }
    proxy(req, res, {
      app,
      cookieName: COOKIE,
      signedIn,
      onOffline: () => {
        ownHeaders(res);
        if (wantsPage(req)) html(res, 502, offlinePage(app, `${originOf(home)}/`, css));
        else json(res, 502, appError(app, 'OFFLINE', `${app.name} is offline.`));
      },
    });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) return void res.destroy();
      ownHeaders(res);
      json(res, 500, { error: 'Something went wrong.' });
    });
  });
  server.headersTimeout = 15_000;
  // cloudflared reuses idle connections for 90 s; closing them first would turn into the odd 502.
  server.keepAliveTimeout = 100_000;
  return server;
}
