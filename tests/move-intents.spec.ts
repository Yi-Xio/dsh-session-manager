import { describe, expect, it } from 'vitest'
import {
  emptyGroupDocument,
  type GroupDocument,
  type WorkspaceOwnership,
} from '../src/shared/contract.ts'
import {
  applyPendingMoveIntents,
  normalizeMoveIntents,
  parseMovePlacement,
  type MoveIntentMap,
} from '../src/host/move-intents.ts'

function sampleDoc(): GroupDocument {
  return {
    ...emptyGroupDocument(),
    revision: 2,
    groups: [{ id: 'g2', name: 'Group B' }],
    orders: {
      '': [
        { kind: 'workspace', id: 'w1' },
        { kind: 'workspace', id: 'w2' },
      ],
      'workspace:w1': [{ kind: 'session', id: 's1' }, { kind: 'session', id: 's2' }],
      'workspace:w2': [{ kind: 'group', id: 'g2' }],
      'group:g2': [{ kind: 'session', id: 's3' }],
    },
  }
}

function intent(overrides: Partial<MoveIntentMap[string]> = {}): MoveIntentMap[string] {
  return {
    sessionId: 's1',
    targetWorkspaceId: 'w2',
    placement: { parent: { kind: 'group', id: 'g2' }, index: 0 },
    createdAt: 1,
    ...overrides,
  }
}

const ownership: WorkspaceOwnership[] = [
  { workspaceId: 'w1', sessionIds: ['s2'] },
  { workspaceId: 'w2', sessionIds: ['s1', 's3'] },
]

describe('pending move intents', () => {
  it('parses valid placements and rejects malformed targets', () => {
    expect(parseMovePlacement({ parent: { kind: 'root' }, index: 0 })).toEqual({
      parent: { kind: 'root' },
      index: 0,
    })
    expect(parseMovePlacement({ parent: { kind: 'workspace', id: 'w2' }, index: 3 })).toEqual({
      parent: { kind: 'workspace', id: 'w2' },
      index: 3,
    })
    expect(parseMovePlacement({ parent: { kind: 'group', id: 'g2' }, index: 1 })).toEqual({
      parent: { kind: 'group', id: 'g2' },
      index: 1,
    })
    expect(parseMovePlacement(null)).toBeUndefined()
    expect(parseMovePlacement([])).toBeUndefined()
    expect(parseMovePlacement({ parent: { kind: 'root' }, index: -1 })).toBeUndefined()
    expect(parseMovePlacement({ parent: { kind: 'root' }, index: 1.5 })).toBeUndefined()
    expect(parseMovePlacement({ parent: { kind: 'session', id: 's1' }, index: 0 })).toBeUndefined()
    expect(parseMovePlacement({ parent: { kind: 'workspace', id: '' }, index: 0 })).toBeUndefined()
  })

  it('keeps only well-formed intents keyed by their own session id', () => {
    const good = intent()
    const normalized = normalizeMoveIntents({
      s1: good,
      wrongKey: intent({ sessionId: 's2' }),
      badPlacement: intent({ sessionId: 'badPlacement', placement: { parent: { kind: 'root' }, index: -1 } }),
      nullEntry: null,
    })
    expect(normalized).toEqual({ s1: good })
    expect(normalizeMoveIntents(null)).toEqual({})
    expect(normalizeMoveIntents([])).toEqual({})
  })

  it('applies a matching intent at its confirmed target slot', () => {
    const result = applyPendingMoveIntents(sampleDoc(), { s1: intent() }, ownership)
    expect(result.changed).toBe(true)
    expect(result.consumed).toEqual(['s1'])
    expect(result.doc.orders['workspace:w1']).toEqual([{ kind: 'session', id: 's2' }])
    expect(result.doc.orders['workspace:w2']).toEqual([{ kind: 'group', id: 'g2' }])
    expect(result.doc.orders['group:g2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'session', id: 's3' },
    ])
  })

  it('falls back to the target workspace head when the intended parent is unusable', () => {
    const result = applyPendingMoveIntents(sampleDoc(), {
      s1: intent({ placement: { parent: { kind: 'group', id: 'missing' }, index: 5 } }),
    }, ownership)
    expect(result.changed).toBe(true)
    expect(result.doc.orders['workspace:w2']).toEqual([
      { kind: 'session', id: 's1' },
      { kind: 'group', id: 'g2' },
    ])
    expect(result.consumed).toEqual(['s1'])
  })

  it('inserts a missing target workspace and discards stale or vanished intents', () => {
    const doc = sampleDoc()
    doc.orders[''] = [{ kind: 'workspace', id: 'w1' }]
    delete doc.orders['workspace:w2']
    delete doc.orders['group:g2']
    const result = applyPendingMoveIntents(
      { ...doc, groups: [] },
      { s1: intent({ placement: { parent: { kind: 'workspace', id: 'w2' }, index: 0 } }) },
      ownership,
    )
    expect(result.changed).toBe(true)
    expect(result.doc.orders['']?.[0]).toEqual({ kind: 'workspace', id: 'w2' })
    expect(result.doc.orders['workspace:w2']).toEqual([{ kind: 'session', id: 's1' }])

    const stale = applyPendingMoveIntents(sampleDoc(), { s1: intent() }, [
      { workspaceId: 'w1', sessionIds: ['s1'] },
      { workspaceId: 'w2', sessionIds: [] },
    ])
    expect(stale).toEqual({ doc: sampleDoc(), changed: false, consumed: ['s1'] })

    const vanished = applyPendingMoveIntents(sampleDoc(), { s1: intent() }, ownership, new Set(['s2']))
    expect(vanished).toEqual({ doc: sampleDoc(), changed: false, consumed: ['s1'] })
  })
})
