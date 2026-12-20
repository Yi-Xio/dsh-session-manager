import { describe, expect, it } from 'vitest'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { selectSessionMembership } from '../src/client/session-membership.ts'

function state(rows: Array<{ id: string; title?: string; blank?: boolean; origin?: string; running?: boolean }>): SessionListState {
  return {
    ids: rows.map(row => row.id),
    byId: Object.fromEntries(rows.map(row => [row.id, {
      id: row.id,
      title: row.title ?? row.id,
      displayTitle: row.title ?? row.id,
      blank: row.blank === true,
      ...(row.origin === undefined ? {} : { origin: row.origin }),
      running: row.running === true,
      updatedAt: 0,
      retainedBy: {},
    }])),
    projectionsBySession: {},
    phase: 'ready',
  } as unknown as SessionListState
}

describe('stable session membership', () => {
  it('keeps identity across title and running-only updates', () => {
    const first = selectSessionMembership(undefined, state([
      { id: 's1', title: 'Old', running: false },
      { id: 's2', title: 'Plain' },
    ]))
    const second = selectSessionMembership(first, state([
      { id: 's1', title: 'New title', running: true },
      { id: 's2', title: 'Changed', blank: false },
    ]))
    expect(second).toBe(first)
    expect(second).toEqual({
      ids: ['s1', 's2'],
      byId: {
        s1: { blank: false },
        s2: { blank: false },
      },
    })
  })

  it('changes identity when ids, blank, origin or row presence changes', () => {
    const base = selectSessionMembership(undefined, state([
      { id: 's1' },
      { id: 's2' },
    ]))
    expect(selectSessionMembership(base, state([
      { id: 's1', blank: true },
      { id: 's2' },
    ]))).not.toBe(base)
    const blank = selectSessionMembership(base, state([
      { id: 's1', blank: true },
      { id: 's2' },
    ]))
    expect(selectSessionMembership(blank, state([
      { id: 's1', blank: true, origin: 'subagent' },
      { id: 's2' },
    ]))).not.toBe(blank)
    expect(selectSessionMembership(base, state([
      { id: 's1' },
      { id: 's2' },
      { id: 's3' },
    ]))).not.toBe(base)
    const noRows = selectSessionMembership(undefined, {
      ids: ['s1'],
      byId: {},
      projectionsBySession: {},
      phase: 'ready',
    } as unknown as SessionListState)
    expect(noRows.byId).toEqual({})
    expect(selectSessionMembership(noRows, state([{ id: 's1' }]))).not.toBe(noRows)
  })
})
