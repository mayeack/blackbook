/**
 * The apps on the splash page, in tile order. To add one: an entry here, an icon in public/icons/<id>.svg, and (unless
 * it has its own code) its hostname pointed at the gate's port in the tunnel config (~/.cloudflared/*.yml).
 */
export interface App {
  id: string;
  name: string;
  host: string;
  /** Loopback port the app itself listens on. */
  port: number;
  /** Where its tile opens. */
  start: string;
  /** The app has a code of its own that doesn't rotate: the tunnel goes straight to it, and here it's only a tile. */
  ownCode?: boolean;
  /** Files browsers and phones fetch without cookies (install assets, health). Matched on the exact path. */
  publicPath?: RegExp;
  /** The app's own JSON errors are { error: { code, message } } rather than { error: message }; ours match. */
  errorObjects?: boolean;
}

export const HOME_ID = 'yeackbot';

export const APPS: readonly App[] = [
  {
    // Also behind Cloudflare Access, which the app checks itself: the code alone never opens it.
    id: HOME_ID,
    name: 'Yeackbot',
    host: 'yeackbot.com',
    port: 4320,
    start: '/today',
    publicPath: /^\/(healthz|manifest\.webmanifest|icons\/[\w-]+\.(png|svg)|apple-touch-icon[\w-]*\.png)$/,
    errorObjects: true,
  },
  {
    id: 'itinerary',
    name: 'Itinerary',
    host: 'itinerary.yeackbot.com',
    port: 4340,
    start: '/',
    ownCode: true,
  },
  {
    id: 'properthought',
    name: 'Proper Thought',
    host: 'properthought.mysteriumcaedis.com',
    port: 1984,
    start: '/',
    publicPath: /^\/favicon\.svg$/,
  },
];

/** Local testing: every app moves to <id>.localhost, on the ports in GATE_UPSTREAMS ("itinerary=4349,yeackbot=4329"). */
export function devApps(upstreams = ''): App[] {
  const ports = new Map(upstreams.split(',').map((s) => s.trim().split('=') as [string, string]));
  return APPS.map((a) => ({ ...a, host: `${a.id}.localhost`, port: Number(ports.get(a.id) ?? a.port) }));
}
