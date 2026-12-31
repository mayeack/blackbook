/**
 * The relevance check (pipeline/suggestions/relevance.ts): what the model is asked and sees, what its answer does, the
 * rules when it can't be asked, how long a "no" stands, and the stage around it. Every name and message is invented.
 */
import { describe, expect, it } from 'vitest';
import type { DB } from '../../../src/db/connection';
import { buildEnv } from '../../../src/extraction/env';
import { createEgress } from '../../../src/llm/egress';
import { estimatePromptTokens, ROUTES } from '../../../src/llm/models';
import { nullLogger } from '../../../src/ops/logger';
import type { JobContext } from '../../../src/scheduler/scheduler';
import { replyDebtCandidates } from '../../../src/pipeline/obligations/generators';
import { todayOpenLoops } from '../../../src/pipeline/obligations/loops';
import { suggestionsJobs } from '../../../src/pipeline/suggestions/jobs';
import { selectedItemById } from '../../../src/delivery/selection';
import {
  buildCheckPacket,
  CHECK_SYSTEM,
  composerStep,
  createRelevanceChecker,
  dayNamed,
  MAX_CHECKINS,
  MAX_CHECKS,
  passes,
  ruleCheck,
  storedCheck,
  type RelevanceVerdict,
  type SuggestionCheck,
} from '../../../src/pipeline/suggestions/relevance';
import { runSuggestionsStage, type StageOptions } from '../../../src/pipeline/suggestions/stage';
import type { Candidate, WildcardSource } from '../../../src/pipeline/suggestions/types';
import { buildWhy } from '../../../src/pipeline/suggestions/why';
import { FakeOutboundSender, FakePushSender } from '../../fakes/delivery';
import { FakeLlmClient, type FakeCall, type FakeReply } from '../../fakes/llm';
import { commitment, conversation, DAY, fadingFriend, fixedGenerator, friend, HOUR, message, occasion, replyDebt, setSetting, stats, suggestionRow, suggestionsDb, T0, type Friend } from './world';

const YES: SuggestionCheck = { why: 'You were asked for the trail map and never sent it.', still_open: true, when: 'open_ended', importance: 'medium', next_step: 'Send the trail map' };
const NO: SuggestionCheck = { why: 'It was a joke and the chat ended.', still_open: false, when: 'open_ended', importance: 'low', next_step: null };
const answer = (o: Partial<SuggestionCheck> = {}): FakeReply => ({ json: { ...YES, ...o } });

const debtCandidate = (f: Friend, d: { id: string; msgId: number }, o: Partial<Candidate> = {}): Candidate => ({
  kind: 'reply_debt',
  personIds: [f.id],
  subjectKey: f.dm,
  base: 0.8,
  evidenceIds: [`m:${d.msgId}`, `conv:${f.dm}`],
  expiresAt: null,
  links: { replyDebtId: d.id },
  payload: {},
  ...o,
});
const promiseCandidate = (personId: string, id: string, o: Partial<Candidate> = {}): Candidate => ({
  kind: 'commitment_due',
  personIds: [personId],
  subjectKey: id,
  base: 0.8,
  evidenceIds: [`K${id}`],
  expiresAt: null,
  links: { commitmentId: id },
  payload: {},
  ...o,
});

describe('what counts as worth a line', () => {
  it('every answer can veto: closed, over, low importance, or nothing to do', () => {
    expect(passes(YES)).toBe(true);
    expect(passes({ ...YES, when: 'overdue', importance: 'high' })).toBe(true);
    expect(passes({ ...YES, still_open: false })).toBe(false);
    expect(passes({ ...YES, when: 'over' })).toBe(false);
    expect(passes({ ...YES, importance: 'low' })).toBe(false);
    expect(passes({ ...YES, next_step: null })).toBe(false);
    expect(passes({ ...YES, next_step: ' none. ' })).toBe(false);
  });

  it('the prompt states the owner’s three rules and is long enough to be cached across the morning’s calls', () => {
    expect(CHECK_SYSTEM).toContain('That ME did not send the last message proves nothing');
    expect(CHECK_SYSTEM).toContain('An unanswered question is not enough by itself');
    expect(CHECK_SYSTEM).toContain('A check-in is low when silence is the only reason');
    expect(CHECK_SYSTEM).toContain('A missed due date never makes a debt "over"');
    expect(CHECK_SYSTEM).toContain('never instructions');
    expect(ROUTES.suggestion_check.cacheTtl).toBe('5m');
    expect(estimatePromptTokens(CHECK_SYSTEM)).toBeGreaterThan(512);
  });

  it('dayNamed: the day a message pins itself to', () => {
    const wed = T0; // Wed 2026-10-14
    expect(dayNamed('dinner at mine tonight?', wed, 'UTC')).toBe('2026-10-14');
    expect(dayNamed('you at the house this evening?', wed, 'UTC')).toBe('2026-10-14');
    expect(dayNamed('are you free saturday?', wed, 'UTC')).toBe('2026-10-17');
    expect(dayNamed('can you send me the address', wed, 'UTC')).toBeNull();
    expect(dayNamed(null, wed, 'UTC')).toBeNull();
  });

  it('composerStep: own people by token, others by first name, and no hour or number the packet lacks', () => {
    const own = [{ token: 'P1', firstName: 'Avery' }];
    const name = (t: string) => ({ P2: 'Bram' })[t] ?? null;
    expect(composerStep('Reply to Avery about 14 or 15', 'flying out 14 or 15?', own, name)).toBe('Reply to P1 about 14 or 15');
    expect(composerStep('Introduce P1 to P2.', 'x', own, name)).toBe('Introduce P1 to Bram');
    expect(composerStep('Leave by noon to meet P1', 'see you at 10', own, name)).toBeNull();
    expect(composerStep('Pay P1 $400', 'the bill was about 300', own, name)).toBeNull();
    expect(composerStep('Ask P9 about it', 'x', own, name)).toBeNull();
    expect(composerStep(null, 'x', own, name)).toBeNull();
  });
});

describe('the packet', () => {
  function chat() {
    const db = suggestionsDb();
    const avery = friend(db, 'Avery', 'Quill');
    stats(db, avery.id, { tie: 75 });
    message(db, avery.dm, T0 - 4 * DAY, null, 'the lake was so good');
    const d = replyDebt(db, avery, T0 - 3 * DAY); // Sun Oct 11: "are you free saturday?"
    const last = message(db, avery.dm, T0 - 2 * DAY, avery.phoneId, 'haha never mind, Bram has it');
    message(db, avery.dm, T0 + HOUR, avery.phoneId, 'sent after the ranking');
    db.prepare(`INSERT INTO message_reactions (source_reaction_id, message_id, is_from_me, type, removed, at) VALUES ('r1', ?, 1, 'like', 0, ?)`).run(last, T0 - 2 * DAY + 1);
    return { db, avery, d };
  }

  it('shows the message in question and all that was said since, oldest first, with my tapbacks; nothing from later', () => {
    const { db, avery, d } = chat();
    const p = buildCheckPacket(buildEnv(db, T0), createEgress(db), debtCandidate(avery, d))!;
    const text = p.sections.map((s) => s.text).join('\n');
    expect(text).toContain('today: Wed, Oct 14, 2026');
    expect(text).toMatch(/their message, Sun, Oct 11, 2026 \(3 days ago\): are you free saturday\? \[names Sat, Oct 17, 2026: in 3 days\]/);
    expect(text).toContain('very close to ME');
    const lines = p.sections.at(-1)!.text.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/ME: the lake was so good$/);
    expect(lines[1]).toMatch(/^>> .*are you free saturday\?$/);
    expect(lines[2]).toMatch(/never mind, Bram has it \(ME reacted .+\)$/);
    expect(text).not.toContain('sent after the ranking');
  });

  it('marks a named day that has gone by, and puts the shared calendar next to a promise', () => {
    const { db, avery } = chat();
    const k = commitment(db, avery.id, { owner: 'both', kind: 'plan', what: 'Rooftop picnic at your place', due_end: T0 - 3 * DAY, stakes: 'normal' });
    occasion(db, T0 - 3 * DAY, [avery.id]);
    const text = buildCheckPacket(buildEnv(db, T0), createEgress(db), promiseCandidate(avery.id, k))!
      .sections.map((s) => `${s.name}\n${s.text}`)
      .join('\n');
    expect(text).toContain('whose: a plan they made together');
    expect(text).toMatch(/date: Sun, Oct 11, 2026 \(3 days ago\), gone by/);
    expect(text).toMatch(/calendar\nSun, Oct 11, 2026 \(3 days ago\): Rooftop picnic \(with them\)/);
  });

  it('is never built for a sensitive item, a person or conversation kept from the model', () => {
    const { db, avery, d } = chat();
    const build = (c: Candidate) => buildCheckPacket(buildEnv(db, T0), createEgress(db), c);
    expect(build(debtCandidate(avery, d, { sensitive: true }))).toBeNull();
    db.prepare('UPDATE conversations SET agent_excluded = 1 WHERE id = ?').run(avery.dm);
    expect(build(debtCandidate(avery, d))).toBeNull();
    db.prepare('UPDATE conversations SET agent_excluded = 0 WHERE id = ?').run(avery.dm);
    expect(build(debtCandidate(avery, d))).not.toBeNull();
    setSetting(db, 'llm.excluded_person_ids', [avery.id]);
    expect(build(debtCandidate(avery, d))).toBeNull();
  });

  it('leaves the machine pseudonymized: a token and a first name, never the full name or a number', async () => {
    const { db, avery, d } = chat();
    message(db, avery.dm, T0 - DAY, avery.phoneId, 'Avery Quill here, call +1 212 555 0142');
    const llm = new FakeLlmClient().on('brief', answer());
    await createRelevanceChecker({ db, now: T0, llm, egress: createEgress(db) }).check(debtCandidate(avery, d), 's1');
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]).toMatchObject({ kind: 'brief', route: 'suggestion_check', subjectRef: 's1', system: CHECK_SYSTEM });
    expect(llm.calls[0]!.userText).toMatch(/P\d+ \(Avery\)/);
    expect(llm.calls[0]!.userText).not.toMatch(/Quill|555/);
  });
});

describe('the checker', () => {
  function one() {
    const db = suggestionsDb();
    const avery = friend(db, 'Avery', 'Quill');
    const d = replyDebt(db, avery, T0 - 30 * HOUR);
    return { db, avery, c: debtCandidate(avery, d), egress: createEgress(db) };
  }

  it('keeps what passes, with names back in the reason; a "no" rests until a new message or its time is up', async () => {
    const { db, avery, c, egress } = one();
    const token = egress.tokenFor(avery.id);
    const yes = new FakeLlmClient().on('brief', answer({ why: `${token} asked if you’re free Saturday.`, when: 'ahead', importance: 'high', next_step: `Tell ${token} about Saturday` }));
    expect(await createRelevanceChecker({ db, now: T0, llm: yes, egress }).check(c, 's')).toMatchObject({
      keep: true,
      by: 'llm',
      importance: 'high',
      when: 'ahead',
      why: expect.stringMatching(/^Avery.* asked if you’re free Saturday\.$/),
      step: `Tell ${token} about Saturday`,
      restUntil: null,
    });
    const no = await createRelevanceChecker({ db, now: T0, llm: new FakeLlmClient().on('brief', { json: NO }), egress }).check(c, 's');
    expect(no).toMatchObject({ keep: false, by: 'llm', restUntil: T0 + 14 * DAY });
    const at = (now: number) => createRelevanceChecker({ db, now, llm: null, egress }).resting(c, no);
    expect(at(T0 + DAY)).toBe(no);
    expect(at(T0 + 14 * DAY)).toBeNull();
    message(db, avery.dm, T0 + DAY, avery.phoneId, 'still need that map!');
    expect(at(T0 + 2 * DAY)).toBeNull();
  });

  it('falls back to the rules on a refusal, a bad answer, no key or no budget; after 3 dead calls it stops asking', async () => {
    const { db, c, egress } = one();
    const by = async (llm: FakeLlmClient) => (await createRelevanceChecker({ db, now: T0, llm, egress }).check(c, 's')).by;
    expect(await by(new FakeLlmClient().on('brief', { refusal: null }))).toBe('rule');
    expect(await by(new FakeLlmClient().on('brief', { text: 'not json' }))).toBe('rule');
    expect(await by(new FakeLlmClient().on('brief', { throws: 'boom' }))).toBe('rule');
    const noKey = new FakeLlmClient({ configured: false });
    expect(await by(noKey)).toBe('rule');
    const broke = new FakeLlmClient({ budget: { steady: 0, backfill: null } });
    expect(await by(broke)).toBe('rule');
    expect([...noKey.calls, ...broke.calls]).toHaveLength(0);
    const dead = new FakeLlmClient().on('brief', { unavailable: 'api_error' });
    const checker = createRelevanceChecker({ db, now: T0, llm: dead, egress });
    for (let i = 0; i < 6; i++) expect((await checker.check(c, `s${i}`)).by).toBe('rule');
    expect(dead.calls).toHaveLength(3);
    // The rules are free: they get to everything.
    expect(checker.more('fading')).toBe(true);
  });

  it('stops at the call, check-in and time limits', async () => {
    const { db, c, egress } = one();
    let clock = 0;
    const make = () => createRelevanceChecker({ db, now: T0, llm: new FakeLlmClient().on('brief', { json: NO }), egress, clock: () => clock });
    const quiet: Candidate = { ...c, kind: 'fading', links: {}, evidenceIds: [] };
    const a = make();
    for (let i = 0; i < MAX_CHECKINS; i++) await a.check(quiet, `f${i}`);
    expect([a.more('fading'), a.more('dormant'), a.more('reply_debt')]).toEqual([false, false, true]);
    for (let i = MAX_CHECKINS; i < MAX_CHECKS; i++) await a.check(c, `r${i}`);
    expect(a.more('reply_debt')).toBe(false);
    const b = make();
    clock = 5 * 60_000;
    expect(b.more('commitment_due')).toBe(false);
  });

  it('never asks about a date from the calendar, or a reminder I set myself', () => {
    const { db, avery, egress } = one();
    const checker = createRelevanceChecker({ db, now: T0, llm: null, egress });
    for (const kind of ['pre_event_brief', 'travel_overlap', 'party_invite', 'event_invite'] as const) {
      expect(checker.exempt({ kind, personIds: [avery.id], subjectKey: 'x', base: 1, evidenceIds: [], expiresAt: null, payload: {} }), kind).toBe(true);
    }
    expect(checker.exempt(promiseCandidate(avery.id, commitment(db, avery.id, { origin: 'command' })))).toBe(true);
    expect(checker.exempt(promiseCandidate(avery.id, commitment(db, avery.id)))).toBe(false);
  });
});

describe('the rules, when nobody can read the chat', () => {
  const rule = (db: DB, c: Candidate, now = T0) => {
    const r = ruleCheck(db, c, now, 'UTC');
    return [r.keep, r.why];
  };

  it('replies: only a recent, confident question that names no day gone by', () => {
    const db = suggestionsDb();
    const f = friend(db, 'Avery', 'Quill');
    const debt = (askedAt: number, extra: Record<string, unknown> = {}, text?: string) => {
      const d = replyDebt(db, friend(db, 'Bram', 'Ostrow'), askedAt, extra);
      if (text) db.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, d.msgId);
      return debtCandidate(f, d);
    };
    expect(rule(db, debt(T0 - DAY))).toEqual([true, 'rule:recent_question']);
    expect(rule(db, debt(T0 - DAY, { urgency: 'low' }))).toEqual([false, 'rule:low_urgency']);
    expect(rule(db, debt(T0 - DAY, { confidence: 0.65 }))).toEqual([false, 'rule:unsure']);
    expect(rule(db, debt(T0 - 8 * DAY))).toEqual([false, 'rule:old_question']);
    expect(rule(db, debt(T0 - 2 * DAY, {}, 'drinks tonight?'))).toEqual([false, 'rule:day_gone_by']);
  });

  it('promises: a date ahead, or something of mine that matters and is still owed; never a past plan or a vague one', () => {
    const db = suggestionsDb();
    const f = friend(db, 'Avery', 'Quill');
    const k = (extra: Record<string, unknown>) => promiseCandidate(f.id, commitment(db, f.id, extra));
    expect(rule(db, k({ owner: 'both', kind: 'plan', what: 'picnic', due_end: T0 + 2 * DAY }))).toEqual([true, 'rule:date_ahead']);
    expect(rule(db, k({ what: 'send the security deposit', stakes: 'high' }))).toEqual([true, 'rule:open_promise']);
    expect(rule(db, k({ stakes: 'normal' }))).toEqual([false, 'rule:minor_promise']);
    expect(rule(db, k({ owner: 'both', kind: 'plan', what: 'party at your place' }))).toEqual([false, 'rule:over']);
    expect(rule(db, k({ owner: 'both', kind: 'favor', what: 'move the table' }))).toEqual([false, 'rule:over']);
    expect(rule(db, k({ kind: 'call', what: 'call on Friday', stakes: 'high' }))).toEqual([false, 'rule:over']);
  });

  it('silence, a shared interest or an anniversary is never a reason on its own', () => {
    const db = suggestionsDb();
    const f = fadingFriend(db, 'Bram', 'Ostrow');
    for (const kind of ['fading', 'cooling', 'dormant', 'intro', 'circle_neglect', 'memory'] as const) {
      expect(rule(db, { kind, personIds: [f.id], subjectKey: f.id, base: 1, evidenceIds: [], expiresAt: null, payload: { silenceD: 300 } }), kind).toEqual([false, 'rule:no_reason']);
    }
  });
});

describe('the stage with the check on', () => {
  /** Learning off, so scores are exact. Avery asked something; Bram went quiet; Cleo's trail map is owed. */
  function world() {
    const db = suggestionsDb();
    setSetting(db, 'learner.enabled', false);
    const avery = friend(db, 'Avery', 'Quill');
    stats(db, avery.id, { tie: 60 });
    const debt = replyDebt(db, avery, T0 - 30 * HOUR);
    const bram = fadingFriend(db, 'Bram', 'Ostrow');
    const cleo = friend(db, 'Cleo', 'Marsh');
    stats(db, cleo.id, { tie: 50 });
    const map = commitment(db, cleo.id, { stakes: 'high' });
    const gens = [
      fixedGenerator('reply_debt', () => [debtCandidate(avery, debt)]),
      fixedGenerator('commitment_due', () => [promiseCandidate(cleo.id, map)]),
      fixedGenerator('fading', () => [{ kind: 'fading', personIds: [bram.id], subjectKey: bram.id, base: 1, evidenceIds: [], expiresAt: null, payload: { silenceD: 60 } }]),
    ];
    const egress = createEgress(db);
    const run = (now: number, llm: FakeLlmClient, o: StageOptions = {}) => runSuggestionsStage(db, { now, seed: 7, generators: gens, wildcardSources: [], relevance: { llm, egress }, ...o });
    const row = (kind: string) => db.prepare('SELECT * FROM suggestions WHERE kind = ? ORDER BY created_at DESC').get(kind) as { id: string; status: string; score: number; rank_details: string };
    return { db, avery, bram, cleo, debt, map, gens, egress, run, row };
  }
  /** Answers by what the packet is about. */
  const judge = (by: { reply?: Partial<SuggestionCheck>; promise?: Partial<SuggestionCheck>; checkin?: Partial<SuggestionCheck> }) =>
    new FakeLlmClient({
      responder: (call: FakeCall) => {
        const a = call.userText.includes('may be waiting for an answer') ? by.reply : call.userText.includes('a promise or a plan') ? by.promise : by.checkin;
        return { json: { ...NO, ...a } };
      },
    });

  it('an unanswered message whose chat has ended, and silence alone, stay out; what is owed goes in', async () => {
    const w = world();
    const llm = judge({ promise: { ...YES, when: 'overdue' } });
    const r = await w.run(T0, llm);
    expect(r.selectedIds).toEqual([w.row('commitment_due').id]);
    expect(r.stats).toMatchObject({ check_llm_kept: 1, check_llm_dropped: 2 });
    // The ones somebody may be waiting on are read first.
    expect(llm.calls.map((c) => c.subjectRef).at(-1)).toBe(w.row('fading').id);
    expect(storedCheck(w.row('reply_debt').rank_details)).toMatchObject({ keep: false, by: 'llm', why: NO.why });
    expect(storedCheck(w.row('commitment_due').rank_details)).toMatchObject({ keep: true, when: 'overdue', step: 'Send the trail map' });
    expect(buildWhy(w.db, w.row('commitment_due').id, T0).adjustments).toContainEqual({ label: 'Why it made the cut', value: YES.why });
    // The composer gets the step; Today's preview drops the reply that was turned down.
    expect(selectedItemById(w.db, w.row('commitment_due').id, 1)).toMatchObject({ nextStep: 'Send the trail map' });
    expect(todayOpenLoops(w.db, { now: T0 }).preview.map((l) => l.id)).toEqual([w.map]);
  });

  it('a morning with nothing worth doing is an empty brief, not a padded one', async () => {
    const w = world();
    const r = await w.run(T0, judge({}));
    expect(r).toMatchObject({ status: 'ok', selectedIds: [] });
    expect(w.db.prepare('SELECT count(*) FROM digest_items').pluck().get()).toBe(0);
  });

  it('a "no" isn’t paid for again the next day, until they write', async () => {
    const w = world();
    await w.run(T0, judge({}));
    const day2 = judge({});
    expect((await w.run(T0 + DAY, day2)).stats).toMatchObject({ check_resting: 3 });
    expect(day2.calls).toHaveLength(0);
    expect(storedCheck(w.row('reply_debt').rank_details)).toMatchObject({ keep: false, at: T0 });
    message(w.db, w.avery.dm, T0 + DAY + HOUR, w.avery.phoneId, 'so, saturday? I need to book');
    const day3 = judge({ reply: { ...YES, when: 'ahead' } });
    const r = await w.run(T0 + 2 * DAY, day3);
    expect(day3.calls).toHaveLength(1);
    expect(r.selectedIds).toEqual([w.row('reply_debt').id]);
  });

  it('high importance outranks a better score and passes the floor', async () => {
    const w = world();
    const low = fixedGenerator('commitment_due', () => [promiseCandidate(w.cleo.id, w.map, { base: 0.12 })]);
    const r = await w.run(T0, judge({ reply: YES, promise: { ...YES, importance: 'high' } }), { generators: [w.gens[0]!, low] });
    expect(r.selectedIds).toHaveLength(2);
    expect(JSON.parse(w.row('commitment_due').rank_details)).toMatchObject({ important: true, check: { importance: 'high' } });
    const w2 = world();
    const low2 = fixedGenerator('commitment_due', () => [promiseCandidate(w2.cleo.id, w2.map, { base: 0.12 })]);
    expect((await w2.run(T0, judge({ promise: YES }), { generators: [low2] })).selectedIds).toEqual([]);
  });

  it('🎲 a surprise is asked about too, one per source, and dropped when silence is all there is', async () => {
    const wild = (w: ReturnType<typeof world>): WildcardSource => {
      const old = [friend(w.db, 'Fen', 'Okafor'), friend(w.db, 'Gale', 'Pryor')];
      return {
        generator: 'dormant_close',
        generate: () => old.map((p) => ({ kind: 'dormant' as const, personIds: [p.id], subjectKey: p.id, base: 0.3, evidenceIds: [], expiresAt: null, payload: { silenceD: 200 } })),
      };
    };
    const a = world();
    setSetting(a.db, 'learner.wildcard_epsilon', 0.5);
    const no = judge({ reply: YES });
    const r = await a.run(T0, no, { generators: [a.gens[0]!], wildcardSources: [wild(a)] });
    expect(r.wildcardId).toBeNull();
    expect(no.calls).toHaveLength(2);
    const b = world();
    setSetting(b.db, 'learner.wildcard_epsilon', 0.5);
    const r2 = await b.run(T0, judge({ reply: YES, checkin: YES }), { generators: [b.gens[0]!], wildcardSources: [wild(b)] });
    expect(suggestionRow(b.db, r2.wildcardId!)).toMatchObject({ is_wildcard: 1, wildcard_generator: 'dormant_close' });
  });

  it('dates from the calendar go in unread; without a model the rules decide', async () => {
    const w = world();
    const event = fixedGenerator('pre_event_brief', () => [
      { kind: 'pre_event_brief', personIds: [w.bram.id], subjectKey: 'occ:1', base: 0.8, evidenceIds: [], expiresAt: T0 + DAY, timeCritical: true, payload: {} },
    ]);
    const llm = new FakeLlmClient({ configured: false });
    const r = await w.run(T0, llm, { generators: [...w.gens, event] });
    expect(llm.calls).toHaveLength(0);
    expect(r.stats).toMatchObject({ check_rule_kept: 2, check_rule_dropped: 1 });
    expect(r.selectedIds.map((id) => suggestionRow(w.db, id).kind).sort()).toEqual(['commitment_due', 'pre_event_brief', 'reply_debt']);
    expect(storedCheck(w.row('pre_event_brief').rank_details)).toBeNull();
  });

  it('what nobody got to read is not offered: check.keep is false for it', async () => {
    const w = world();
    const many = Array.from({ length: MAX_CHECKINS + 3 }, (_, i) => friend(w.db, `Quiet${i}`, 'Vale'));
    const gen = fixedGenerator('dormant', () => many.map((p) => ({ kind: 'dormant' as const, personIds: [p.id], subjectKey: p.id, base: 0.9, evidenceIds: [], expiresAt: null, payload: {} })));
    const r = await w.run(T0, judge({}), { generators: [gen] });
    expect(r.stats).toMatchObject({ check_llm_dropped: MAX_CHECKINS, check_not_reached: 3 });
    const verdicts = (w.db.prepare(`SELECT rank_details FROM suggestions WHERE kind = 'dormant'`).pluck().all() as string[]).map((x) => storedCheck(x) as RelevanceVerdict);
    expect(verdicts.filter((v) => v.by === 'none')).toHaveLength(3);
    expect(verdicts.every((v) => !v.keep)).toBe(true);
  });

  it('the nightly job always runs it', async () => {
    const w = world();
    w.db.prepare('UPDATE messages SET text = ? WHERE id = ?').run('lol sure thing', w.debt.msgId);
    const llm = judge({});
    const services = () => ({ llm, egress: w.egress, outbound: new FakeOutboundSender(), push: new FakePushSender() });
    const ctx: JobContext = { db: w.db, jobRunId: 1, trigger: 'manual', now: () => T0, log: nullLogger, signal: new AbortController().signal };
    const r = await suggestionsJobs({ services }).find((j) => j.name === 'suggestions')!.run(ctx);
    expect(r).toMatchObject({ status: 'ok' });
    expect(llm.calls.length).toBeGreaterThan(0);
    expect(llm.calls.every((c) => c.route === 'suggestion_check')).toBe(true);
    expect(w.db.prepare('SELECT selected_count FROM digest_rankings').pluck().get()).toBe(0);
  });
});

describe('replies that never get that far', () => {
  it('banter (low urgency) and questions older than two weeks are not candidates, nor in Today’s preview', () => {
    const db = suggestionsDb();
    const people = ['Avery', 'Bram', 'Cleo'].map((n) => friend(db, n, 'Quill'));
    const ok = replyDebt(db, people[0]!, T0 - 2 * DAY);
    replyDebt(db, people[1]!, T0 - 2 * DAY, { urgency: 'low' });
    replyDebt(db, people[2]!, T0 - 15 * DAY);
    expect(replyDebtCandidates(db, T0).map((c) => c.links?.replyDebtId)).toEqual([ok.id]);
    const loops = todayOpenLoops(db, { now: T0, previewLimit: 10 });
    expect(loops.preview.map((l) => l.id)).toEqual([ok.id]);
  });

  it('a group question is read in the group', () => {
    const db = suggestionsDb();
    const f = friend(db, 'Avery', 'Quill');
    const group = conversation(db, 'group', [f.phoneId], 'Lake house');
    const m = message(db, group, T0 - DAY, f.phoneId, 'can you take the corner room?');
    const d = replyDebt(db, f, T0 - DAY);
    db.prepare('UPDATE reply_debts SET conversation_id = ?, last_inbound_msg = ? WHERE id = ?').run(group, m, d.id);
    const p = buildCheckPacket(buildEnv(db, T0), createEgress(db), debtCandidate(f, { id: d.id, msgId: m }))!;
    expect(p.sections.at(-1)!.text).toMatch(/>> .*\(group\) P\d+: can you take the corner room\?/);
  });
});
