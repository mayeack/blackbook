/** Relays a request that passed the gate to the app's loopback port, streaming both ways. */
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { App } from './apps';

/** Per-connection headers. Transfer-Encoding stays: Node re-frames the body to match it. */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'expect'];

function endToEnd(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = { ...headers };
  for (const name of (headers.connection ?? '').split(',')) delete out[name.trim().toLowerCase()];
  for (const name of HOP_BY_HOP) delete out[name];
  return out;
}

/** The app never sees the gate's own cookie. */
export function withoutCookie(header: string | undefined, name: string): string | undefined {
  const kept = (header ?? '').split(';').filter((c) => c.trim() && c.split('=')[0]!.trim() !== name);
  return kept.length ? kept.map((c) => c.trim()).join('; ') : undefined;
}

/** Cloudflare keeps static files at its edge, which would hand them out without the code; `private` stops that. */
export function privateCaching(value: string | undefined): string {
  if (!value) return 'private';
  if (/\b(private|no-store)\b/i.test(value)) return value;
  const rest = value.split(',').map((d) => d.trim()).filter((d) => d && !/^(public|s-maxage=.*)$/i.test(d));
  return ['private', ...rest].join(', ');
}

export interface ProxyOptions {
  app: App;
  cookieName: string;
  /** True once the visitor's session was checked; false for the app's public files. */
  signedIn: boolean;
  onOffline: () => void;
}

export function proxy(req: IncomingMessage, res: ServerResponse, o: ProxyOptions): void {
  const headers = endToEnd(req.headers);
  const cookie = withoutCookie(req.headers.cookie, o.cookieName);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;

  const upstream = http.request({ host: '127.0.0.1', port: o.app.port, method: req.method, path: req.url, headers, agent: false });
  upstream.on('response', (up) => {
    const out = endToEnd(up.headers);
    if (o.signedIn) out['cache-control'] = privateCaching(up.headers['cache-control']);
    res.writeHead(up.statusCode ?? 502, out);
    up.pipe(res);
    up.on('error', () => res.destroy());
  });
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else o.onOffline();
  });
  // The visitor left (or the response ended): let go of the app's side too.
  res.on('close', () => upstream.destroy());
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}
