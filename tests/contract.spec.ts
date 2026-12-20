import { describe, expect, it } from 'vitest'
import {
  MAX_EXPANSION_ENTRIES,
  MAX_GROUPS,
  emptyGroupDocument,
  normalizeExpansionSnapshot,
  normalizeExpansionState,
  normalizeGroupDocument,
  normalizeGroupsSnapshot,
  type GroupDocument,
  type GroupRecord,
  type TreeNodeRef,
} from '../src/shared/contract.ts'

function doc(groups: GroupRecord[] = [], orders: Record<string, TreeNodeRef[]> = {}): unknown {
  return { revision: 0, groups, orders }
}

function sampleDocument(): GroupDocument {
  return {
    revision: 4,
    groups: [
      { id: 'g-root', name: 'Work' },
      { id: 'g-child', name: 'Client' },
      { id: 'g-session', name: 'Bugs' },
      { id: 'g-deep', name: 'Urgent' },
    ],
    orders: {
      '': [
        { kind: 'group', id: 'g-root' },
        { kind: 'workspace', id: 'ws-1' },
        { kind: 'session', id: 'u-1' },
      ],
      'group:g-root': [
        { kind: 'group', id: 'g-child' },
        { kind: 'workspace', id: 'ws-2' },
      ],
      'workspace:ws-1': [
        { kind: 'session', id: 's-1' },
        { kind: 'group', id: 'g-session' },
      ],
      'group:g-session': [
        { kind: 'session', id: 's-2' },
        { kind: 'group', id: 'g-deep' },
      ],
      'group:g-deep': [{ kind: 'session', id: 's-3' }],
    },
  }
}

describe('unified tree contract', () => {
  it('accepts and preserves one unified child order per parent', () => {
    const input = sampleDocument()
    const out = normalizeGroupDocument(input)
    expect(out).toEqual(input)
  })

  it('derives both group roles from position without persisted kind/scope fields', () => {
    const out = normalizeGroupDocument(doc(
      [
        { id: 'g-work', name: 'Work' },
        { id: 'g-session', name: 'Bugs' },
      ],
      {
        '': [{ kind: 'group', id: 'g-work' }, { kind: 'workspace', id: 'w1' }],
        'group:g-work': [{ kind: 'workspace', id: 'w2' }],
        'workspace:w1': [{ kind: 'group', id: 'g-session' }, { kind: 'session', id: 's1' }],
        'group:g-session': [{ kind: 'session', id: 's2' }],
      },
    ))
    expect(out).not.toBeNull()
    // The stored shape has no group kind/scope, and both roles are legal.
    expect(out!.groups.every(group => Object.keys(group).sort().join(',') === 'id,name')).toBe(true)
    expect(out!.orders['group:g-work']).toEqual([{ kind: 'workspace', id: 'w2' }])
    expect(out!.orders['group:g-session']).toEqual([{ kind: 'session', id: 's2' }])
  })

  it('trims names and omits canonical empty child lists', () => {
    const out = normalizeGroupDocument(doc(
      [{ id: 'g', name: '  Work  ' }],
      { '': [{ kind: 'group', id: 'g' }], 'group:g': [] },
    ))
    expect(out).toEqual({
      revision: 0,
      groups: [{ id: 'g', name: 'Work' }],
      orders: { '': [{ kind: 'group', id: 'g' }] },
    })
  })

  it('creates an empty document with revision zero', () => {
    expect(emptyGroupDocument()).toEqual({ revision: 0, groups: [], orders: {} })
    expect(normalizeGroupDocument(emptyGroupDocument())).toEqual(emptyGroupDocument())
  })

  it('rejects missing or malformed top-level structure', () => {
    expect(normalizeGroupDocument(null)).toBeNull()
    expect(normalizeGroupDocument({ groups: [] })).toBeNull()
    expect(normalizeGroupDocument({ groups: [], orders: [] })).toBeNull()
    expect(normalizeGroupDocument({ groups: 'x', orders: {} })).toBeNull()
    expect(normalizeGroupDocument({ groups: [], orders: { '': 'x' } })).toBeNull()
    expect(normalizeGroupDocument({ groups: [], orders: { '': [null] } })).toBeNull()
  })

  it('rejects invalid group records and duplicate group ids', () => {
    expect(normalizeGroupDocument(doc([
      { id: 'g', name: '   ' },
    ], { '': [{ kind: 'group', id: 'g' }] }))).toBeNull()
    expect(normalizeGroupDocument(doc([
      { id: 'g', name: 'ok' },
      { id: 'g', name: 'duplicate' },
    ]))).toBeNull()
    expect(normalizeGroupDocument(doc([
      { id: '', name: 'no id' },
    ]))).toBeNull()
    expect(normalizeGroupDocument(doc([
      { id: 'g', name: 4 as unknown as string },
    ]))).toBeNull()
  })

  it('rejects unknown, malformed and orphan parent order keys', () => {
    expect(normalizeGroupDocument(doc([], { 'session:s1': [] }))).toBeNull()
    expect(normalizeGroupDocument(doc([], { 'group:missing': [{ kind: 'session', id: 's' }] }))).toBeNull()
    expect(normalizeGroupDocument(doc([], { 'workspace:missing': [{ kind: 'session', id: 's' }] }))).toBeNull()
    expect(normalizeGroupDocument(doc([], { nope: [] }))).toBeNull()
    expect(normalizeGroupDocument(doc([], { group: [] }))).toBeNull()
  })

  it('rejects duplicate node references and cycles', () => {
    // One session cannot appear at both root and workspace.
    expect(normalizeGroupDocument(doc(
      [],
      {
        '': [{ kind: 'session', id: 's' }],
        'workspace:w1': [{ kind: 'session', id: 's' }],
      },
    ))).toBeNull()
    // The same group used twice is a duplicate/cycle.
    expect(normalizeGroupDocument(doc(
      [
        { id: 'g1', name: 'G1' },
        { id: 'g2', name: 'G2' },
      ],
      {
        '': [{ kind: 'group', id: 'g1' }],
        'group:g1': [{ kind: 'group', id: 'g2' }],
        'group:g2': [{ kind: 'group', id: 'g1' }],
      },
    ))).toBeNull()
    // A group record not reachable from root rejects the document.
    expect(normalizeGroupDocument(doc(
      [{ id: 'orphan', name: 'Orphan' }],
      {},
    ))).toBeNull()
    // Duplicate workspace/group refs reject.
    expect(normalizeGroupDocument(doc(
      [{ id: 'g', name: 'G' }],
      { '': [{ kind: 'group', id: 'g' }, { kind: 'group', id: 'g' }] },
    ))).toBeNull()
  })

  it('enforces the parent/child matrix and workspace boundaries', () => {
    // Workspaces cannot nest inside workspaces.
    expect(normalizeGroupDocument(doc(
      [],
      {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'workspace', id: 'w2' }],
      },
    ))).toBeNull()
    // Workspaces cannot sit inside workspace-level groups? Allowed; inside
    // session-level groups (inside a workspace) rejected below.
    expect(normalizeGroupDocument(doc(
      [{ id: 'g', name: 'G' }],
      {
        '': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'group', id: 'g' }],
        'group:g': [{ kind: 'workspace', id: 'w2' }],
      },
    ))).toBeNull()
    // A workspace-level group cannot contain sessions.
    expect(normalizeGroupDocument(doc(
      [{ id: 'g', name: 'G' }],
      { '': [{ kind: 'group', id: 'g' }], 'group:g': [{ kind: 'session', id: 's' }] },
    ))).toBeNull()
    // A session inside a workspace-level group under a group is also rejected.
    expect(normalizeGroupDocument(doc(
      [{ id: 'outer', name: 'Outer' }, { id: 'inner', name: 'Inner' }],
      {
        '': [{ kind: 'group', id: 'outer' }],
        'group:outer': [{ kind: 'group', id: 'inner' }],
        'group:inner': [{ kind: 'session', id: 's' }],
      },
    ))).toBeNull()
    // A workspace-level group contains workspaces and child workspace-level groups.
    expect(normalizeGroupDocument(doc(
      [{ id: 'outer', name: 'Outer' }, { id: 'inner', name: 'Inner' }],
      {
        '': [{ kind: 'group', id: 'outer' }],
        'group:outer': [
          { kind: 'group', id: 'inner' },
          { kind: 'workspace', id: 'w1' },
        ],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
      },
    ))).not.toBeNull()
  })

  it('rejects documents over the group cap', () => {
    const groups = Array.from({ length: MAX_GROUPS + 1 }, (_, index) => ({
      id: `g${String(index)}`,
      name: 'x',
    }))
    expect(normalizeGroupDocument(doc(groups, {}))).toBeNull()
  })

  it('validates Host group snapshots with ownership uniqueness', () => {
    const valid = {
      doc: sampleDocument(),
      ownership: [
        { workspaceId: 'w1', sessionIds: ['s1', 's2'] },
        { workspaceId: 'w2', sessionIds: [] },
      ],
    }
    expect(normalizeGroupsSnapshot(valid)).toEqual(valid)
    expect(normalizeGroupsSnapshot({ doc: sampleDocument() })).toBeNull()
    expect(normalizeGroupsSnapshot({
      doc: sampleDocument(),
      ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }, { workspaceId: 'w1', sessionIds: [] }],
    })).toBeNull()
    expect(normalizeGroupsSnapshot({
      doc: sampleDocument(),
      ownership: [{ workspaceId: 'w1', sessionIds: ['s1'] }, { workspaceId: 'w2', sessionIds: ['s1'] }],
    })).toBeNull()
    expect(normalizeGroupsSnapshot({
      doc: { groups: [] },
      ownership: [],
    })).toBeNull()
  })

  it('validates explicit disclosure maps for groups and workspaces only', () => {
    expect(normalizeExpansionState({ 'g:work': false, 'ws:w1': true, 'g:work:child': true })).toEqual({
      'g:work': false,
      'g:work:child': true,
      'ws:w1': true,
    })
    expect(normalizeExpansionState({})).toEqual({})
    expect(normalizeExpansionState({ 'g:': true })).toBeNull()
    expect(normalizeExpansionState({ 'gs:work': true })).toBeNull()
    expect(normalizeExpansionState({ [`g:${'x'.repeat(129)}`]: true })).toBeNull()
    expect(normalizeExpansionState({ 'g:work': 1 })).toBeNull()
    expect(normalizeExpansionState({ 'g:work': 'false' })).toBeNull()
    expect(normalizeExpansionState([])).toBeNull()
    expect(normalizeExpansionState({ toString: true })).toBeNull()
    const overCap = Object.fromEntries(Array.from(
      { length: MAX_EXPANSION_ENTRIES + 1 },
      (_, index) => [`g:${String(index)}`, true],
    ))
    expect(normalizeExpansionState(overCap)).toBeNull()
  })

  it('validates versioned disclosure snapshots without coercing missing fields', () => {
    const snapshot = { version: 7, expansion: { 'ws:w1': false, 'g:work': true } }
    expect(normalizeExpansionSnapshot(snapshot)).toEqual({
      version: 7,
      expansion: { 'g:work': true, 'ws:w1': false },
    })
    expect(normalizeExpansionSnapshot({ version: 0, expansion: {} })).toEqual({ version: 0, expansion: {} })
    expect(normalizeExpansionSnapshot({ version: 0 })).toBeNull()
    expect(normalizeExpansionSnapshot({ version: -1, expansion: {} })).toBeNull()
    expect(normalizeExpansionSnapshot({ version: 1.5, expansion: {} })).toBeNull()
    expect(normalizeExpansionSnapshot({ version: '1', expansion: {} })).toBeNull()
    expect(normalizeExpansionSnapshot({ version: 1, expansion: { 'g:x': null } })).toBeNull()
    expect(normalizeExpansionSnapshot(null)).toBeNull()
  })
})
