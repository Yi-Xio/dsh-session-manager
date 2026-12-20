/**
 * Pure derivations tested against official snapshot shapes.
 */
import { describe, expect, it } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { messages } from './i18n.ts'
import {
  mainSessionId,
  rowStatus,
  runningSubagentCount,
  sessionMatchesQuery,
  sessionShown,
  timeLabel,
  type SessionStatusSnapshot,
  type SessionStatusView as SessionStatus,
} from '../src/client/select.ts'

const id = (value: string): SessionId => value as SessionId

function row(value: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: id(value),
    title: value,
    displayTitle: value,
    running: false,
    blank: false,
    updatedAt: 0,
    retainedBy: {},
    ...overrides,
  } as SessionSummary
}

function list(rows: readonly SessionSummary[]): SessionListState {
  return {
    ids: rows.map(entry => entry.id),
    byId: Object.fromEntries(rows.map(entry => [entry.id, entry])),
    projectionsBySession: {},
  } as unknown as SessionListState
}

function statuses(entries: Readonly<Record<string, Partial<SessionStatus>>>): SessionStatusSnapshot {
  const map = new Map<SessionId, SessionStatus>()
  for (const [key, value] of Object.entries(entries)) {
    map.set(id(key), {
      running: undefined,
      pendingInteraction: undefined,
      completionUnread: false,
      ...value,
    } as SessionStatus)
  }
  return map
}

describe('mainSessionId and sessionShown', () => {
  it('derives the main-view retained session id', () => {
    const retained = row('current', { retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] })
    const other = row('other', { retainedBy: { recentViews: 2 } as SessionSummary['retainedBy'] })
    expect(mainSessionId(list([other, retained]))).toBe(id('current'))
    expect(mainSessionId(list([other]))).toBeUndefined()
  })

  it('shows ordinary sessions and only the retained blank placeholder', () => {
    const current = row('current', { blank: true, retainedBy: { mainView: 1 } as SessionSummary['retainedBy'] })
    const spent = row('spent', { blank: true })
    const real = row('real')
    const sessions = list([current, spent, real])
    const main = mainSessionId(sessions)
    expect(sessionShown(current, current.id, main)).toBe(true)
    expect(sessionShown(spent, spent.id, main)).toBe(false)
    expect(sessionShown(real, real.id, main)).toBe(true)
    expect(sessionShown(undefined, id('missing'), main)).toBe(false)
  })

  it('hides subagent rows while ignoring pin/archive state', () => {
    const child = row('child', { origin: 'subagent', parentId: id('parent') })
    expect(sessionShown(child, child.id, child.id)).toBe(false)
    // An ordinary row with no archive filter still shows regardless of any
    // external archive/pin snapshot; those facts are not inputs to the rule.
    const archived = row('archived', { title: 'Archived' })
    expect(sessionShown(archived, archived.id, undefined)).toBe(true)
  })
})

describe('sessionMatchesQuery', () => {
  it('matches durable titles and the localized untitled fallback', () => {
    const untitled = row('no-title', { title: undefined, displayTitle: 'repo-dir' })
    expect(sessionMatchesQuery(untitled, 'untitled', 'Untitled')).toBe(true)
    expect(sessionMatchesQuery(untitled, 'repo-dir', 'Untitled')).toBe(false)
    expect(sessionMatchesQuery(row('named', { title: 'Weekly Report' }), 'report')).toBe(true)
    expect(sessionMatchesQuery(row('named', { title: 'Weekly Report' }), 'missing')).toBe(false)
    expect(sessionMatchesQuery(undefined, '')).toBe(false)
  })

  it('never matches blank placeholders or missing rows', () => {
    const blank = row('blank', { blank: true, title: 'New Session' })
    expect(sessionMatchesQuery(blank, 'new', 'Untitled')).toBe(false)
    expect(sessionMatchesQuery(blank, '', 'Untitled')).toBe(false)
  })
})

describe('runningSubagentCount and rowStatus', () => {
  it('counts running subagent children with the summary fallback', () => {
    const parent = row('parent')
    const child = row('child', { origin: 'subagent', running: true })
    const sessions = list([parent, child])
    ;(sessions.projectionsBySession as Record<string, unknown>).parent = {
      values: { subagentCatalog: [{ id: id('child') }] },
    }
    expect(runningSubagentCount(sessions, id('parent'), new Map())).toBe(1)
    expect(runningSubagentCount(sessions, id('parent'), statuses({ child: { running: false } }))).toBe(0)
    expect(runningSubagentCount(sessions, id('other'), new Map())).toBe(0)
  })

  it('prefers pending interaction over running, running over unread, else idle', () => {
    const snapshot = statuses({
      waiting: { running: true, pendingInteraction: { kind: 'question' } as SessionStatus['pendingInteraction'] },
      running: { running: true, completionUnread: true },
      unread: { completionUnread: true },
      quiet: {},
    })
    expect(rowStatus(snapshot, id('waiting'), messages)).toEqual({ state: 'warning', trailing: messages.statusQuestion })
    expect(rowStatus(snapshot, id('running'), messages)).toEqual({ state: 'ongoing' })
    expect(rowStatus(snapshot, id('unread'), messages)).toEqual({ state: 'done' })
    expect(rowStatus(snapshot, id('quiet'), messages)).toEqual({ state: 'idle' })
    expect(rowStatus(snapshot, id('absent'), messages)).toEqual({ state: 'idle' })
    expect(rowStatus(snapshot, id('absent'), messages, true)).toEqual({ state: 'ongoing' })
    expect(rowStatus(snapshot, id('absent'), messages, false, 1)).toEqual({ state: 'ongoing' })
  })

  it('keeps the warning dot for an unknown pending kind', () => {
    const snapshot = statuses({ odd: { pendingInteraction: { kind: 'invented' } as SessionStatus['pendingInteraction'] } })
    expect(rowStatus(snapshot, id('odd'), messages)).toEqual({ state: 'warning' })
  })
})

describe('timeLabel', () => {
  const now = 1_000_000_000_000
  const MIN = 60_000
  const HOUR = 3_600_000
  const DAY = 86_400_000

  it('dates a row with the bucket its age falls in', () => {
    expect(timeLabel(now - 30_000, now, messages)).toBe(messages.timeNow)
    expect(timeLabel(now - 5 * MIN, now, messages)).toBe(messages.timeMinutes(5))
    expect(timeLabel(now - 5 * HOUR, now, messages)).toBe(messages.timeHours(5))
    expect(timeLabel(now - 5 * DAY, now, messages)).toBe(messages.timeDays(5))
    expect(timeLabel(now - 70 * DAY, now, messages)).toBe(messages.timeMonths(2))
    expect(timeLabel(now - 800 * DAY, now, messages)).toBe(messages.timeYears(2))
  })

  it('puts each boundary in the coarser bucket', () => {
    expect(timeLabel(now - (MIN - 1), now, messages)).toBe(messages.timeNow)
    expect(timeLabel(now - MIN, now, messages)).toBe(messages.timeMinutes(1))
    expect(timeLabel(now - HOUR, now, messages)).toBe(messages.timeHours(1))
    expect(timeLabel(now - DAY, now, messages)).toBe(messages.timeDays(1))
    expect(timeLabel(now - 30 * DAY, now, messages)).toBe(messages.timeMonths(1))
    expect(timeLabel(now - 365 * DAY, now, messages)).toBe(messages.timeYears(1))
  })

  it('dates a moment ahead of the clock as now', () => {
    expect(timeLabel(now + MIN, now, messages)).toBe(messages.timeNow)
  })
})
