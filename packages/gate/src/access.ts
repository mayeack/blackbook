/**
 * The weekly access code, the session cookie it buys, and the one-minute pass that carries a signed-in visitor to an
 * app on another domain. Everything is derived from the state's secret and the current week, so when the week turns
 * the old code and every session signed in with it stop working together.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { GateState } from './state';
import { WORDS } from './words';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Weeks turn on Mondays at 11:00 UTC: the small hours in California (3 am, 4 am in summer). */
const ANCHOR_MS = Date.UTC(1970, 0, 5, 11);
const CODE_WORDS = 4;
const PASS_MS = 60_000;

const weekOf = (now: number) => Math.floor((now - ANCHOR_MS) / WEEK_MS);
export const weekEndsAt = (now: number) => ANCHOR_MS + (weekOf(now) + 1) * WEEK_MS;

const mac = (state: GateState, purpose: string, payload: string) =>
  createHmac('sha256', state.secret).update(`${purpose}\n${payload}`).digest();

/** This week's code, e.g. "maple-otter-canyon-drum" (about 36 bits). */
export function accessCode(state: GateState, now: number): string {
  let n = BigInt(`0x${mac(state, 'code', `${state.generation}.${weekOf(now)}`).toString('hex')}`);
  const size = BigInt(WORDS.length);
  const words: string[] = [];
  for (let i = 0; i < CODE_WORDS; i++) {
    words.push(WORDS[Number(n % size)]!);
    n /= size;
  }
  return words.join('-');
}

/** Case, spaces and dashes don't matter: phones capitalize and people dictate. */
const plain = (code: string) => code.toLowerCase().replace(/[^a-z]/g, '');
const digest = (s: string) => createHash('sha256').update(s).digest();

export const codeMatches = (state: GateState, typed: string, now: number) =>
  timingSafeEqual(digest(plain(typed)), digest(plain(accessCode(state, now))));

const sign = (state: GateState, purpose: string, payload: string) => `${payload}.${mac(state, purpose, payload).toString('base64url')}`;

/** The payload's fields if the signature is good, else null. */
function verify(state: GateState, purpose: string, token: string | undefined): string[] | null {
  const cut = token?.lastIndexOf('.') ?? -1;
  if (!token || cut < 0) return null;
  const payload = token.slice(0, cut);
  const given = Buffer.from(token.slice(cut + 1), 'base64url');
  const expected = mac(state, purpose, payload);
  return given.length === expected.length && timingSafeEqual(given, expected) ? payload.split('.') : null;
}

const nonce = () => randomBytes(12).toString('base64url');

export const issueSession = (state: GateState, now: number) => sign(state, 'session', [state.generation, weekOf(now), nonce()].join('.'));

export function isSession(state: GateState, token: string | undefined, now: number): boolean {
  const f = verify(state, 'session', token);
  return f !== null && Number(f[0]) === state.generation && Number(f[1]) === weekOf(now);
}

/** A single-use pass for one app, good for a minute. */
export const issuePass = (state: GateState, appId: string, now: number) => sign(state, 'pass', [appId, now + PASS_MS, nonce()].join('.'));

export class PassChecker {
  private used = new Map<string, number>();

  redeem(state: GateState, appId: string, token: string | undefined, now: number): boolean {
    for (const [id, expires] of this.used) if (expires <= now) this.used.delete(id);
    const f = verify(state, 'pass', token);
    if (!f || f[0] !== appId || Number(f[1]) <= now || this.used.has(f[2]!)) return false;
    this.used.set(f[2]!, Number(f[1]));
    return true;
  }
}
