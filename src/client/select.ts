/**
 * Pure derivations over the official session snapshots.
 *
 * Nothing here touches React or the Cordis context: every function takes the
 * snapshots it reads and returns plain data, keeping the visible-row rule,
 * search match rule, status dot and relative time testable without mounting
 * the browser. Pin and archive state is deliberately absent from all of them.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Messages, TimeBucket } from './i18n.ts'

/**
 * The part of the DSH 0.3.0-rc.3 unified Session status this tree reads.
 * Keeping the contract structural lets pure derivations stay independent of
 * presentation packages and easy to exercise with plain test snapshots.
 */
export interface SessionStatusView {
  /** Latest known running state; absent until a baseline or event establishes it. */
  readonly running: boolean | undefined
  /** Highest-precedence domain request awaiting user interaction. */
  readonly pendingInteraction: { readonly kind: string } | undefined
  /** Whether an unobserved stop still needs acknowledgement. */
  readonly completionUnread: boolean
}

/** Current UI status indexed by Session identity. */
export type SessionStatusSnapshot = ReadonlyMap<SessionId, SessionStatusView>

/** State a row's leading dot can be in, in the shipped primitive's vocabulary. */
type RowState = 'idle' | 'warning' | 'ongoing' | 'done'

/** One row's leading dot plus the text that replaces its timestamp. */
interface RowStatus {
  /** Which dot to paint. */
  state: RowState
  /** Short status text for the trailing cell; absent when the timestamp stands. */
  trailing?: string
}

/**
 * The session the main view currently retains.
 *
 * This is the shipped tree's own `mainSessionId`, and it is also the only blank
 * session allowed a row: every other blank is a spent provisional draft.
 * @param list - sessions list snapshot.
 * @returns the retained session's id, or `undefined` when none is retained.
 */
export function mainSessionId(list: SessionListState): SessionId | undefined {
  return Object.values(list.byId)
    .find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
}

/**
 * Whether one session can render as a row at all.
 *
 * Ordinary sessions do. Two classes do not:
 *   - a blank one is a provisional New Session that has not received a
 *     message; only the blank retained by the main view is shown, and every
 *     other blank remains a spent draft hidden from the tree;
 *   - a subagent child is shown by its parent's own header, never as a
 *     top-level row.
 *
 * Pin and archive state are deliberately ignored: archived rows stay visible
 * as ordinary nodes and never block opening.
 * @param row - the session's list row, when the catalog has it.
 * @param id - the session id being tested.
 * @param main - the retained session id.
 * @returns whether the session belongs in the tree.
 */
export function sessionShown(
  row: { readonly blank: boolean; readonly origin?: string } | undefined,
  id: SessionId,
  main: SessionId | undefined,
): boolean {
  if (row === undefined) return false
  if (row.origin === 'subagent') return false
  if (row.blank && id !== main) return false
  return true
}

/**
 * Whether one visible non-blank session matches a search query.
 *
 * The row's displayed title is the durable title, falling back to the
 * localized untitled label — never `displayTitle`, which may be a directory
 * basename the row does not render. A blank placeholder is not a conversation
 * and never matches.
 * @param row - session list row.
 * @param normalizedQuery - trimmed, lower-cased query.
 * @param untitled - localized label for a session with no stored title.
 * @returns whether the row matches.
 */
export function sessionMatchesQuery(
  row: SessionSummary | undefined,
  normalizedQuery: string,
  untitled = 'Untitled',
): boolean {
  if (row === undefined || row.blank) return false
  if (normalizedQuery === '') return true
  return (row.title || untitled).toLowerCase().includes(normalizedQuery)
}

/** Copy key for each pending-interaction kind the shipped rows label. */
const PENDING_COPY: Readonly<Record<string, 'statusApproval' | 'statusPlanReview' | 'statusQuestion'>> = {
  approval: 'statusApproval',
  'plan-review': 'statusPlanReview',
  question: 'statusQuestion',
}

/**
 * Running subagents of one Session.
 *
 * The catalog's `subagentCatalog` is the Host projection a parent row already
 * carries; a child's own status may not have arrived yet, so the Session
 * summary's running flag is the fallback — the same pair the shipped
 * `runningChildCount` reads.
 * @param list - sessions list snapshot.
 * @param parentId - the Session whose children are counted.
 * @param statuses - unified UI status snapshot.
 * @returns how many children are running.
 */
export function runningSubagentCount(
  list: SessionListState,
  parentId: SessionId,
  statuses: SessionStatusSnapshot,
): number {
  const catalog = list.projectionsBySession[parentId]?.values.subagentCatalog
  if (catalog === undefined) return 0
  let running = 0
  for (const child of catalog) {
    const state = statuses.get(child.id)?.running ?? list.byId[child.id]?.running
    if (state === true) running += 1
  }
  return running
}

/**
 * One row's status.
 *
 * A pending interaction outranks running, which outranks running subagents,
 * which outrank a finished-but-unread completion — the same precedence the
 * shipped status dots use. A pending kind this plugin has no copy for keeps the
 * warning dot and leaves the timestamp in place rather than printing a raw kind.
 * @param statuses - unified UI status snapshot.
 * @param id - the session to read.
 * @param messages - copy for the pending label.
 * @param runningFallback - the Session summary's running flag, used while the
 * unified status has no entry for the row.
 * @param runningSubagents - how many of the Session's children are running.
 * @returns the dot state and optional trailing label.
 */
export function rowStatus(
  statuses: SessionStatusSnapshot,
  id: SessionId,
  messages: Messages,
  runningFallback = false,
  runningSubagents = 0,
): RowStatus {
  const status = statuses.get(id)
  if (status?.pendingInteraction !== undefined) {
    const key = PENDING_COPY[status.pendingInteraction.kind]
    return key === undefined ? { state: 'warning' } : { state: 'warning', trailing: messages[key] }
  }
  if ((status?.running ?? runningFallback) === true) return { state: 'ongoing' }
  if (runningSubagents > 0) return { state: 'ongoing' }
  if (status?.completionUnread === true) return { state: 'done' }
  return { state: 'idle' }
}

/**
 * Compact relative-time bucketing, mirroring `relativeTime` from
 * `@deepseek-ai/dsh-client-ui-primitives` so the two surfaces dating the same
 * session never disagree.
 *
 * The boundaries are restated rather than imported on purpose: this module is
 * the dependency-free half of the Client, and the primitives' runtime entry
 * cannot load outside the shell's own module table, so importing it would drag
 * the whole component library into every derivation. Only the boundaries can
 * drift — the bucket vocabulary itself is the primitives' own
 * ({@link TimeBucket} is `RelativeTimeUnit`), and `select.spec.ts` pins every
 * boundary through {@link timeLabel}.
 * @param at - epoch ms of the dated moment.
 * @param now - current epoch ms.
 * @returns the bucket plus its magnitude (0 for "now"). A moment ahead of `now`
 * reads as "now": the first comparison takes any diff below a minute, a negative
 * one included.
 */
function relativeTime(at: number, now: number): { unit: TimeBucket; n: number } {
  const MIN = 60_000
  const HOUR = 3_600_000
  const DAY = 86_400_000
  const diff = now - at
  if (diff < MIN) return { unit: 'now', n: 0 }
  if (diff < HOUR) return { unit: 'minutes', n: Math.floor(diff / MIN) }
  if (diff < DAY) return { unit: 'hours', n: Math.floor(diff / HOUR) }
  if (diff < 30 * DAY) return { unit: 'days', n: Math.floor(diff / DAY) }
  if (diff < 365 * DAY) return { unit: 'months', n: Math.floor(diff / (30 * DAY)) }
  return { unit: 'years', n: Math.floor(diff / (365 * DAY)) }
}

/**
 * One row's timestamp label.
 * @param at - epoch ms the row was last updated.
 * @param now - current epoch ms.
 * @param messages - copy for the bucket.
 * @returns the localized, bucketed label.
 */
export function timeLabel(at: number, now: number, messages: Messages): string {
  const { unit, n } = relativeTime(at, now)
  switch (unit) {
    case 'now': return messages.timeNow
    case 'minutes': return messages.timeMinutes(n)
    case 'hours': return messages.timeHours(n)
    case 'days': return messages.timeDays(n)
    case 'months': return messages.timeMonths(n)
    case 'years': return messages.timeYears(n)
  }
}
