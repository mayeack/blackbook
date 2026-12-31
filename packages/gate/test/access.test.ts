import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessCode, codeMatches, issuePass, issueSession, isSession, PassChecker, WEEK_MS, weekEndsAt } from '../src/access';
import { Limiter, visitorKey } from '../src/limiter';
import { dataDirFrom, StateStore } from '../src/state';
import { WORDS } from '../src/words';

const state = { secret: 's'.repeat(43), generation: 0 };
const WED = Date.UTC(2026, 11, 30, 20);

describe('the weekly code', () => {
  it('is four words and stays the same all week', () => {
    const code = accessCode(state, WED);
    expect(code).toMatch(/^[a-z]+(-[a-z]+){3}$/);
    expect(accessCode(state, weekEndsAt(WED) - 1)).toBe(code);
    expect(accessCode(state, weekEndsAt(WED) - WEEK_MS)).toBe(code);
  });

  it('changes every 7 days, on Monday at 11:00 UTC', () => {
    expect(new Date(weekEndsAt(WED)).toISOString()).toBe('2027-01-04T11:00:00.000Z');
    const codes = Array.from({ length: 52 }, (_, i) => accessCode(state, WED + i * WEEK_MS));
    expect(new Set(codes).size).toBe(52);
    expect(weekEndsAt(weekEndsAt(WED)) - weekEndsAt(WED)).toBe(7 * 86_400_000);
  });

  it('differs by secret and by generation', () => {
    expect(accessCode({ ...state, generation: 1 }, WED)).not.toBe(accessCode(state, WED));
    expect(accessCode({ ...state, secret: 't'.repeat(43) }, WED)).not.toBe(accessCode(state, WED));
  });

  it('accepts any case and spacing, and nothing else', () => {
    const code = accessCode(state, WED);
    expect(codeMatches(state, code, WED)).toBe(true);
    expect(codeMatches(state, `  ${code.toUpperCase().replaceAll('-', ' ')} `, WED)).toBe(true);
    expect(codeMatches(state, '', WED)).toBe(false);
    expect(codeMatches(state, `${code}s`, WED)).toBe(false);
    expect(codeMatches(state, code, WED + WEEK_MS)).toBe(false);
  });

  it('draws from a long list of distinct plain words', () => {
    expect(new Set(WORDS).size).toBe(WORDS.length);
    expect(WORDS.length).toBeGreaterThanOrEqual(500);
    expect(WORDS.filter((w) => !/^[a-z]{3,9}$/.test(w))).toEqual([]);
  });
});

describe('sessions and passes', () => {
  it('a session ends with its week or a rotation', () => {
    const s = issueSession(state, WED);
    expect(isSession(state, s, weekEndsAt(WED) - 1)).toBe(true);
    expect(isSession(state, s, weekEndsAt(WED))).toBe(false);
    expect(isSession({ ...state, generation: 1 }, s, WED)).toBe(false);
  });

  it('refuses tampered, foreign and missing tokens', () => {
    const s = issueSession(state, WED);
    const later = s.replace(/^0\.(\d+)/, (_, w) => `0.${Number(w) + 1}`);
    for (const t of [undefined, '', '.', 'x', `${s}x`, s.slice(0, -2), later, issuePass(state, 'itinerary', WED)]) {
      expect(isSession(state, t, WED)).toBe(false);
    }
    expect(isSession(state, later, WED + WEEK_MS)).toBe(false);
  });

  it('a pass works once, for its app, for a minute', () => {
    const p = new PassChecker();
    const pass = issuePass(state, 'properthought', WED);
    expect(p.redeem(state, 'itinerary', pass, WED)).toBe(false);
    expect(p.redeem(state, 'properthought', pass, WED + 60_000)).toBe(false);
    expect(p.redeem(state, 'properthought', pass, WED + 59_000)).toBe(true);
    expect(p.redeem(state, 'properthought', pass, WED + 59_001)).toBe(false);
    expect(p.redeem(state, 'properthought', issueSession(state, WED), WED)).toBe(false);
  });
});

describe('state', () => {
  let dir: string;
  beforeEach(() => void (dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')), 'data')));
  afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

  it('is created once, private to the user, and shared by every process', () => {
    const a = new StateStore(dir);
    const b = new StateStore(dir);
    expect(b.read()).toEqual(a.read());
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(a.stateFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['gate.json']);
  });

  it('a rotation reaches a running gate', () => {
    const running = new StateStore(dir);
    const before = accessCode(running.read(), WED);
    new StateStore(dir).rotate();
    expect(running.read().generation).toBe(1);
    expect(accessCode(running.read(), WED)).not.toBe(before);
    expect(fs.statSync(running.stateFile).mode & 0o777).toBe(0o600);
  });

  it('a damaged file is an error, never a new or empty secret', () => {
    const s = new StateStore(dir);
    for (const bad of ['{"secret":"","generation":0}', '{}', 'nope']) {
      fs.writeFileSync(s.stateFile, bad);
      expect(() => new StateStore(dir)).toThrow();
    }
  });

  it('tests can not use the real folder', () => {
    expect(() => dataDirFrom({ VITEST: 'true' })).toThrow(/temporary/);
  });
});

describe('limiter', () => {
  it('blocks after the limit, then opens when the window ends', () => {
    const l = new Limiter(2, 1000);
    l.hit('a', 0);
    expect(l.blockedFor('a', 1)).toBe(0);
    l.hit('a', 1);
    expect(l.blockedFor('a', 2)).toBe(1);
    expect(l.blockedFor('b', 2)).toBe(0);
    expect(l.blockedFor('a', 1000)).toBe(0);
  });

  it('counts an IPv6 /64 as one visitor', () => {
    expect(visitorKey('2001:db8:1:2:3:4:5:6')).toBe(visitorKey('2001:db8:1:2::9'));
    expect(visitorKey('2001:db8::1')).toBe('2001:db8:0:0');
    expect(visitorKey('2001:db8:1:2::9')).not.toBe(visitorKey('2001:db8:1:3::9'));
    expect(visitorKey('192.0.2.7')).toBe('192.0.2.7');
    expect(visitorKey('::ffff:192.0.2.7')).toBe('::ffff:192.0.2.7');
  });
});
