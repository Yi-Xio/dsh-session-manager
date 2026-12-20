import { describe, expect, it } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { buildLiveSessions, buildLiveWorkspaces } from '../src/client/live-facts.ts'
import { selectSessionMembership, type SessionMembershipCatalog } from '../src/client/session-membership.ts'

function sid(value: string): SessionId {
  return value as SessionId
}

function row(value: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(value),
    title: value,
    displayTitle: value,
    running: false,
    blank: false,
    updatedAt: 0,
    retainedBy: { mainView: 0, sideView: 0, panel: 0 },
    ...overrides,
  } as SessionSummary
}

function list(rows: SessionSummary[]): SessionMembershipCatalog {
  const state = {
    ids: rows.map(entry => entry.id),
    byId: Object.fromEntries(rows.map(entry => [entry.id, entry])),
    projectionsBySession: {},
    phase: 'ready',
  } as unknown as SessionListState
  return selectSessionMembership(undefined, state)
}

function workspace(id: string, sessionIds: string[]): WorkspaceView {
  return {
    workspaceId: id,
    path: `/tmp/${id}`,
    title: id,
    sessionIds: sessionIds.map(sid),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as WorkspaceView
}

describe('live ownership derivation', () => {
  it('prefers Host ownership for known sessions over a filtered snapshot', () => {
    const result = buildLiveWorkspaces({
      list: list([row('s1'), row('u1')]),
      // The runtime-filtered view temporarily hides s1 and includes a stale owner for u1.
      workspaces: [workspace('w1', []), workspace('w2', ['u1'])],
      hostOwnership: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
      factsKnownSessionIds: new Set(['s1', 'u1']),
      // Snapshot owners observed with the facts already hid s1 and showed u1.
      factsSnapshotOwners: new Map([['u1', 'w2']]),
      pendingMoves: new Map(),
      pendingDeletes: new Set(),
      pendingWorkspaces: new Set(),
    })
    expect(result).toEqual([
      { workspaceId: 'w1', sessionIds: ['s1'] },
      { workspaceId: 'w2', sessionIds: [] },
    ])
  })

  it('accepts a snapshot ownership move observed after the Host facts', () => {
    const result = buildLiveWorkspaces({
      list: list([row('s1')]),
      workspaces: [workspace('w1', []), workspace('w2', ['s1'])],
      hostOwnership: [{ workspaceId: 'w1', sessionIds: ['s1'] }],
      factsKnownSessionIds: new Set(['s1']),
      factsSnapshotOwners: new Map([['s1', 'w1']]),
      pendingMoves: new Map(),
      pendingDeletes: new Set(),
      pendingWorkspaces: new Set(),
    })
    expect(result).toEqual([
      { workspaceId: 'w1', sessionIds: [] },
      { workspaceId: 'w2', sessionIds: ['s1'] },
    ])
  })

  it('falls back to the snapshot for new sessions and blanks, and applies overlays', () => {
    const result = buildLiveWorkspaces({
      list: list([row('blank', { blank: true }), row('new'), row('gone')]),
      workspaces: [
        workspace('w1', ['blank', 'new', 'gone']),
        workspace('w2', []),
      ],
      hostOwnership: [
        { workspaceId: 'w1', sessionIds: [] },
        { workspaceId: 'w2', sessionIds: [] },
        { workspaceId: 'host-only', sessionIds: [] },
      ],
      factsKnownSessionIds: new Set(['blank']),
      factsSnapshotOwners: new Map([['blank', 'w1']]),
      pendingMoves: new Map([['new', 'w2']]),
      pendingDeletes: new Set(['gone']),
      pendingWorkspaces: new Set(['pending']),
    })
    expect(result).toEqual([
      { workspaceId: 'w1', sessionIds: ['blank'] },
      { workspaceId: 'w2', sessionIds: ['new'] },
      { workspaceId: 'host-only', sessionIds: [] },
      { workspaceId: 'pending', sessionIds: [] },
    ])
  })

  it('derives session eligibility while skipping optimistically deleted ids', () => {
    const facts = buildLiveSessions(list([
      row('plain'),
      row('blank', { blank: true }),
      row('sub', { origin: 'subagent' }),
      row('deleted'),
    ]), new Set(['deleted']))
    expect([...facts.entries()]).toEqual([
      ['plain', { blank: false }],
      ['blank', { blank: true }],
      ['sub', { blank: false, origin: 'subagent' }],
    ])
  })
})
