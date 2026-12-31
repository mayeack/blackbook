import net from 'node:net';

/** Counts wrong codes per key in fixed windows. In memory: a restart forgets them, and the codes are long enough. */
export class Limiter {
  private windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Seconds until `key` may try again; 0 when it isn't blocked. */
  blockedFor(key: string, now: number): number {
    const w = this.windows.get(key);
    return !w || now >= w.resetAt || w.count < this.limit ? 0 : Math.ceil((w.resetAt - now) / 1000);
  }

  hit(key: string, now: number): void {
    if (this.windows.size > 10_000) for (const [k, w] of this.windows) if (now >= w.resetAt) this.windows.delete(k);
    const w = this.windows.get(key);
    if (!w || now >= w.resetAt) this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
    else w.count++;
  }

  reset(key: string): void {
    this.windows.delete(key);
  }
}

/** One IPv6 customer holds a whole /64, so it counts as one visitor. */
export function visitorKey(ip: string): string {
  if (!net.isIPv6(ip) || ip.includes('.')) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left;
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':');
}
