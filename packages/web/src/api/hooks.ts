import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  EventPickFeedback,
  EventPickItem,
  EventPicksEmailDisconnect,
  EventPicksEmailStatus,
  EventPicksEmailTest,
  EventPicksResponse,
  GmailDisconnectResult,
  GmailStatus,
  GphotosDisconnectResult,
  GphotosSessionStart,
  GphotosSessionView,
  GphotosStatus,
  TicketList,
} from '@yb/shared';
import { normalizeEventsPage, normalizeGoogleStatus, normalizeOccasionDetail } from '../lib/events';
import { emailNotConfigured, gmailNotConfigured, gphotosNotConfigured, sessionActive } from '../lib/googleProducts';
import { withPick } from '../lib/picks';
import type { TicketsWhen } from '../lib/tickets';
import { api, ApiError, isApiError, qs } from './client';
import type {
  ActivityPage,
  AttendeeClues,
  EventsWhen,
  HiddenPage,
  Me,
  PeoplePage,
  PeopleSort,
  PersonDetail,
  RevealedIdentity,
  SessionMessages,
  SourcesView,
  TimelinePage,
  UndoResult,
} from './types';

export const keys = {
  me: ['me'] as const,
  people: (q: string, sort: PeopleSort) => ['people', { q, sort }] as const,
  person: (id: string) => ['person', id] as const,
  timeline: (id: string) => ['timeline', id] as const,
  session: (personId: string, sessionId: string) => ['session', personId, sessionId] as const,
  sources: ['sources'] as const,
  activity: ['activity'] as const,
  hidden: ['settings', 'hidden'] as const,
  events: (when: EventsWhen) => ['events', when] as const,
  event: (id: string) => ['event', id] as const,
  clues: (eventId: string, personId: string) => ['event', eventId, 'clues', personId] as const,
  google: ['google', 'status'] as const,
  tickets: (when: TicketsWhen) => ['tickets', when] as const,
  eventPicks: ['event-picks'] as const,
  eventPicksEmail: ['event-picks', 'email'] as const,
  gmail: ['gmail', 'status'] as const,
  gphotos: ['gphotos', 'status'] as const,
  gphotosSession: (id: string) => ['gphotos', 'session', id] as const,
};

/** 501 = that API hasn't landed on this server yet: show "not available", don't retry. */
export const isNotImplemented = (e: unknown) => isApiError(e) && e.status === 501;
const retryOnce = (count: number, e: unknown) => count < 1 && !(isApiError(e) && (e.status === 501 || (e.status >= 400 && e.status < 500)));

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: () => api.get<Me>('/me'), staleTime: 5 * 60_000 });

export function usePeople(q: string, sort: PeopleSort) {
  return useInfiniteQuery({
    queryKey: keys.people(q, sort),
    queryFn: ({ pageParam }) => api.get<PeoplePage>(`/people${qs({ q, sort, cursor: pageParam, limit: 200 })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
  });
}

export const usePerson = (id: string) =>
  useQuery({ queryKey: keys.person(id), queryFn: () => api.get<PersonDetail>(`/people/${encodeURIComponent(id)}`) });

/** source: a channel ('whatsapp', 'instagram', …) or null for everything. */
export function useTimeline(id: string, source: string | null = null, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...keys.timeline(id), source ?? 'all'],
    queryFn: ({ pageParam }) =>
      api.get<TimelinePage>(`/people/${encodeURIComponent(id)}/timeline${qs({ cursor: pageParam, limit: 30, source })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // Keep the old list while a filter change loads, but never show another person's timeline.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === id ? prev : undefined),
    enabled,
  });
}

export const useSessionMessages = (personId: string, sessionId: string, enabled: boolean) =>
  useQuery({
    queryKey: keys.session(personId, sessionId),
    queryFn: () =>
      api.get<SessionMessages>(`/people/${encodeURIComponent(personId)}/sessions/${encodeURIComponent(sessionId)}/messages`),
    enabled,
    staleTime: 5 * 60_000,
  });

/** On demand only (a mutation, so the full value is never cached or refetched in the background). */
export const useReveal = (personId: string) =>
  useMutation({
    mutationFn: (identityId: string) =>
      api.get<RevealedIdentity>(`/people/${encodeURIComponent(personId)}/identities/${encodeURIComponent(identityId)}/reveal`),
  });

export const useSources = () =>
  useQuery({ queryKey: keys.sources, queryFn: () => api.get<SourcesView>('/sources'), refetchInterval: 60_000 });

export function useActivity() {
  return useInfiniteQuery({
    queryKey: keys.activity,
    queryFn: ({ pageParam }) => api.get<ActivityPage>(`/activity${qs({ cursor: pageParam, limit: 50 })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
}

export const useHidden = () => useQuery({ queryKey: keys.hidden, queryFn: () => api.get<HiddenPage>('/settings/hidden') });

/** Unhide is journaled: the person reappears everywhere and the change shows (undoable) in the activity feed. */
export function useUnhide() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<{ batchId: string }>(`/settings/hidden/${encodeURIComponent(id)}/unhide`),
    meta: { silent: true },
    onSuccess: () => void qc.invalidateQueries(),
  });
}

export interface UndoVars {
  id: string;
  cascade?: boolean;
  dryRun?: boolean;
}

/** Undo one change batch or a whole run. A real undo can change anything, so everything is refetched. */
export function useUndo(target: 'batch' | 'run') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, cascade, dryRun }: UndoVars) =>
      api.post<UndoResult>(
        `/${target === 'batch' ? 'activity' : 'runs'}/${encodeURIComponent(id)}/undo${dryRun ? '?dryRun=1' : ''}`,
        cascade ? { cascade: true } : {},
      ),
    meta: { silent: true },
    onSuccess: (res) => {
      if (!res.dryRun) void qc.invalidateQueries();
    },
  });
}

// ---------------------------------------------------------------------------------------------- events

export function useEvents(when: EventsWhen) {
  return useInfiniteQuery({
    queryKey: keys.events(when),
    queryFn: async ({ pageParam }) => normalizeEventsPage(await api.get<unknown>(`/events${qs({ when, cursor: pageParam })}`)),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: retryOnce,
  });
}

export const useEvent = (id: string) =>
  useQuery({
    queryKey: keys.event(id),
    queryFn: async () => {
      const ev = normalizeOccasionDetail(await api.get<unknown>(`/events/${encodeURIComponent(id)}`));
      if (!ev) throw new ApiError(502, 'BAD_RESPONSE', 'The server sent an unexpected response.');
      return ev;
    },
    retry: retryOnce,
  });

/** One attendee's clues with their messages; fetched only once the card is opened (`enabled`). */
export const useAttendeeClues = (eventId: string, personId: string, enabled: boolean) =>
  useQuery({
    queryKey: keys.clues(eventId, personId),
    queryFn: () => api.get<AttendeeClues>(`/events/${encodeURIComponent(eventId)}/clues/${encodeURIComponent(personId)}`),
    enabled,
    staleTime: 5 * 60_000,
    retry: retryOnce,
  });

// ---------------------------------------------------------------------------------------------- Google Calendar

/** Until the OAuth client exists every /google path answers 503 GOOGLE_NOT_CONFIGURED: that is a status, not an error. */
export const useGoogleStatus = () =>
  useQuery({
    queryKey: keys.google,
    queryFn: async () => {
      try {
        return normalizeGoogleStatus(await api.get<unknown>('/google/status'));
      } catch (e) {
        if (isApiError(e) && e.code === 'GOOGLE_NOT_CONFIGURED') return normalizeGoogleStatus({ configured: false });
        throw e;
      }
    },
    retry: retryOnce,
    staleTime: 60_000,
  });

const invalidateCalendar = (qc: ReturnType<typeof useQueryClient>) => {
  void qc.invalidateQueries({ queryKey: keys.google });
  void qc.invalidateQueries({ queryKey: keys.sources });
  void qc.invalidateQueries({ queryKey: ['events'] });
};

/** Sets how each calendar counts (attending / candidate / classify / excluded). Read-only toward Google. */
export function useSetCalendarTreatments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (calendars: { id: string; treatment: string }[]) => api.post<unknown>('/google/calendars', { calendars }),
    meta: { silent: true },
    onSuccess: () => invalidateCalendar(qc),
  });
}

/** Disconnects Google; `deleteData` also deletes every synced calendar and event on the server. */
export function useGoogleDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (o: { deleteData?: boolean } = {}) => api.post<unknown>('/google/disconnect', o.deleteData ? { deleteData: true } : {}),
    meta: { silent: true },
    onSuccess: () => {
      invalidateCalendar(qc);
      // When nothing else held a Google token the grant was revoked: Gmail and Photos read as disconnected too.
      void qc.invalidateQueries({ queryKey: keys.gmail });
      void qc.invalidateQueries({ queryKey: keys.gphotos });
    },
  });
}

// ---------------------------------------------------------------------------------------------- tickets

/** The ticket ledger from Gmail (GET /tickets), keyset-paged. */
export function useTickets(when: TicketsWhen) {
  return useInfiniteQuery({
    queryKey: keys.tickets(when),
    queryFn: ({ pageParam }) => api.get<TicketList>(`/tickets${qs({ when, cursor: pageParam })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: retryOnce,
  });
}

// ---------------------------------------------------------------------------------------------- event picks

/** The latest week's picks (sent or ready), the answer counts the ranker learns from, and whether picks are on. */
export const useEventPicks = () =>
  useQuery({ queryKey: keys.eventPicks, queryFn: () => api.get<EventPicksResponse>('/event-picks'), retry: retryOnce });

export interface PickFeedbackVars {
  id: string;
  verdict: EventPickFeedback['verdict'];
}

/** POST /event-picks/:id/feedback: the owner's own answer on one pick ('undo' takes it back). Answers the updated pick. */
export const postPickFeedback = ({ id, verdict }: PickFeedbackVars) =>
  api.post<EventPickItem>(`/event-picks/${encodeURIComponent(id)}/feedback`, { verdict } satisfies EventPickFeedback);

/** Shows the updated pick right away, then refetches for the new history counts. Errors toast (not silent). */
export function usePickFeedback() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: postPickFeedback,
    onSuccess: (item) => {
      qc.setQueryData<EventPicksResponse>(keys.eventPicks, (old) => (old ? withPick(old, item) : old));
      void qc.invalidateQueries({ queryKey: keys.eventPicks });
    },
  });
}

// ---------------------------------------------------------------------------------------------- Gmail & Google Photos

/** Like /google/status: 503 GOOGLE_NOT_CONFIGURED is a status ("set up the OAuth client"), not an error. */
async function orNotConfigured<T>(get: () => Promise<T>, fallback: () => T): Promise<T> {
  try {
    return await get();
  } catch (e) {
    if (isApiError(e) && e.code === 'GOOGLE_NOT_CONFIGURED') return fallback();
    throw e;
  }
}

export const useGmailStatus = () =>
  useQuery({
    queryKey: keys.gmail,
    queryFn: () => orNotConfigured(() => api.get<GmailStatus>('/gmail/status'), gmailNotConfigured),
    retry: retryOnce,
    staleTime: 60_000,
  });

export const useGphotosStatus = () =>
  useQuery({
    queryKey: keys.gphotos,
    queryFn: () => orNotConfigured(() => api.get<GphotosStatus>('/gphotos/status'), gphotosNotConfigured),
    retry: retryOnce,
    staleTime: 60_000,
  });

/**
 * After a Gmail / Photos disconnect. When nothing else held a Google token the server revoked the grant and
 * disconnected every product (even when Google refused the revocation, so `revoked` alone can't tell): Calendar too.
 */
const invalidateProduct = (qc: ReturnType<typeof useQueryClient>, key: readonly unknown[]) => {
  void qc.invalidateQueries({ queryKey: key });
  void qc.invalidateQueries({ queryKey: keys.sources });
  void qc.invalidateQueries({ queryKey: keys.google });
};

/** Disconnects Gmail; `deleteData` also deletes the ticket emails and events yeackbot recorded. */
export function useGmailDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (o: { deleteData?: boolean } = {}) => api.post<GmailDisconnectResult>('/gmail/disconnect', o.deleteData ? { deleteData: true } : {}),
    meta: { silent: true },
    onSuccess: () => {
      invalidateProduct(qc, keys.gmail);
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    },
  });
}

/** "Email me" (the brief and the weekly picks by email): connected?, the address it sends to, the last email. */
export const useEmailStatus = () =>
  useQuery({
    queryKey: keys.eventPicksEmail,
    queryFn: () => orNotConfigured(() => api.get<EventPicksEmailStatus>('/event-picks/email'), emailNotConfigured),
    retry: retryOnce,
    staleTime: 60_000,
  });

/** A short test email to his own address. */
export function useEmailTest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<EventPicksEmailTest>('/event-picks/email/test', {}),
    meta: { silent: true },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.eventPicksEmail }),
  });
}

/** Disconnects "Email me" (the brief and the picks come by text only). */
export function useEmailDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<EventPicksEmailDisconnect>('/event-picks/email/disconnect', {}),
    meta: { silent: true },
    onSuccess: () => invalidateProduct(qc, keys.eventPicksEmail),
  });
}

/** Disconnects Google Photos (files and open picks are always cleared); `deleteData` also deletes screenshot records. */
export function useGphotosDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (o: { deleteData?: boolean } = {}) => api.post<GphotosDisconnectResult>('/gphotos/disconnect', o.deleteData ? { deleteData: true } : {}),
    meta: { silent: true },
    onSuccess: () => invalidateProduct(qc, keys.gphotos),
  });
}

/** Starts a Google Photos Picker session (the caller opens its page). */
export function useStartPick() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<GphotosSessionStart>('/gphotos/session'),
    meta: { silent: true },
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.gphotos }),
  });
}

/**
 * One picker session's progress, polled while it is still moving: every 3 s while picking and downloading, every 15 s
 * while the Mac reads the screenshots (the gphotos job runs once a minute).
 */
export const useGphotosSession = (id: string | null) =>
  useQuery({
    queryKey: keys.gphotosSession(id ?? ''),
    queryFn: () => api.get<GphotosSessionView>(`/gphotos/session/${encodeURIComponent(id!)}`),
    enabled: !!id,
    retry: retryOnce,
    refetchInterval: (q) => {
      const s = q.state.data;
      if (!s) return 3_000;
      if (!sessionActive(s)) return false;
      return s.status === 'done' ? 15_000 : 3_000;
    },
  });
