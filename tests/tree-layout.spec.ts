import { describe, expect, it } from 'vitest'
import type { GroupDocument } from '../src/shared/contract.ts'
import {
  GROUP_ROW_HEIGHT,
  SESSION_ROW_HEIGHT,
  layoutSearchResults,
  layoutTree,
  markerTopForSlot,
  visibleRowRange,
} from '../src/client/tree-layout.ts'

function richDocument(): GroupDocument {
  return {
    revision: 1,
    groups: [
      { id: 'g-work', name: 'Work' },
      { id: 'g-child', name: 'Client' },
      { id: 'sg', name: 'Session group' },
      { id: 'sg-child', name: 'Nested' },
    ],
    orders: {
      '': [
        { kind: 'group', id: 'g-work' },
        { kind: 'workspace', id: 'w1' },
        { kind: 'session', id: 'u1' },
      ],
      'group:g-work': [
        { kind: 'group', id: 'g-child' },
        { kind: 'workspace', id: 'w2' },
      ],
      'group:g-child': [{ kind: 'workspace', id: 'w3' }],
      'workspace:w1': [
        { kind: 'group', id: 'sg' },
        { kind: 'session', id: 's2' },
      ],
      'group:sg': [
        { kind: 'group', id: 'sg-child' },
        { kind: 'session', id: 's1' },
      ],
      'group:sg-child': [{ kind: 'session', id: 's3' }],
    },
  }
}

describe('flattened unified tree layout', () => {
  it('lays out nested groups, workspaces, sessions and the leading blank row in display order', () => {
    const layout = layoutTree({
      doc: richDocument(),
      workspaceIds: new Set(['w1', 'w2', 'w3']),
      expansion: { 'ws:w1': true },
      blankSessionId: 'blank',
      blankOwnerId: 'w1',
      isSessionVisible: () => true,
    })
    expect(layout.rows.map(row => row.key)).toEqual([
      'group:g-work',
      'group:g-child',
      'workspace:w3',
      'workspace:w2',
      'workspace:w1',
      'session:blank',
      'group:sg',
      'group:sg-child',
      'session:s3',
      'session:s1',
      'session:s2',
      'session:u1',
    ])
    expect(layout.rows.map(row => row.depth)).toEqual([0, 1, 2, 1, 0, 1, 1, 2, 3, 2, 1, 0])
    expect(layout.rows.find(row => row.key === 'session:blank')?.blank).toBe(true)
    expect(layout.rows.find(row => row.key === 'session:u1')?.workspaceId).toBeUndefined()
    expect(layout.totalHeight).toBe(7 * GROUP_ROW_HEIGHT + 5 * SESSION_ROW_HEIGHT)
    expect(layout.totalHeight).toBe(422)
  })

  it('records marker boundaries for expanded containers and after the blank placeholder', () => {
    const layout = layoutTree({
      doc: richDocument(),
      workspaceIds: new Set(['w1', 'w2', 'w3']),
      expansion: { 'ws:w1': true },
      blankSessionId: 'blank',
      blankOwnerId: 'w1',
      isSessionVisible: () => true,
    })
    expect(markerTopForSlot(layout, { parent: { kind: 'root' }, index: 0 })).toBe(0)
    expect(markerTopForSlot(layout, { parent: { kind: 'workspace', id: 'w1' }, index: 0 })).toBe(214)
    expect(markerTopForSlot(layout, { parent: { kind: 'group', id: 'sg' }, index: 1 })).toBe(320)
    expect(markerTopForSlot(layout, { parent: { kind: 'group', id: 'sg' }, index: 2 })).toBe(354)
    expect(markerTopForSlot(layout, { parent: { kind: 'root' }, index: 3 })).toBe(422)
    expect(markerTopForSlot(layout, { parent: { kind: 'root' }, index: 4 })).toBeUndefined()
  })

  it('keeps boundary indices stable when invisible or missing nodes are skipped', () => {
    const layout = layoutTree({
      doc: {
        revision: 1,
        groups: [],
        orders: {
          '': [
            { kind: 'workspace', id: 'w1' },
            { kind: 'session', id: 'hidden' },
          ],
          'workspace:w1': [
            { kind: 'session', id: 's1' },
            { kind: 'session', id: 's2' },
          ],
        },
      },
      workspaceIds: new Set(['w1']),
      expansion: { 'ws:w1': true },
      isSessionVisible: (id, workspaceId) => workspaceId === 'w1' || id !== 'hidden',
    })
    expect(layout.rows.map(row => row.key)).toEqual(['workspace:w1', 'session:s1', 'session:s2'])
    expect(markerTopForSlot(layout, { parent: { kind: 'workspace', id: 'w1' }, index: 1 })).toBe(70)
    expect(markerTopForSlot(layout, { parent: { kind: 'root' }, index: 2 })).toBe(104)
  })

  it('honors explicit collapse and the active-workspace expansion default', () => {
    const doc: GroupDocument = {
      revision: 1,
      groups: [{ id: 'g', name: 'Group' }],
      orders: {
        '': [{ kind: 'group', id: 'g' }],
        'group:g': [{ kind: 'workspace', id: 'w1' }],
        'workspace:w1': [{ kind: 'session', id: 's1' }],
      },
    }
    const collapsedGroup = layoutTree({
      doc,
      workspaceIds: new Set(['w1']),
      expansion: { 'g:g': false },
      isSessionVisible: () => true,
    })
    expect(collapsedGroup.rows.map(row => row.key)).toEqual(['group:g'])
    expect(markerTopForSlot(collapsedGroup, { parent: { kind: 'group', id: 'g' }, index: 0 })).toBe(36)

    const defaultWorkspace = layoutTree({
      doc,
      workspaceIds: new Set(['w1']),
      expansion: {},
      activeWorkspaceId: 'w1',
      isSessionVisible: () => true,
    })
    expect(defaultWorkspace.rows.map(row => row.key)).toEqual(['group:g', 'workspace:w1', 'session:s1'])
    expect(markerTopForSlot(defaultWorkspace, { parent: { kind: 'workspace', id: 'w1' }, index: 0 })).toBe(72)

    const collapsedWorkspace = layoutTree({
      doc,
      workspaceIds: new Set(['w1']),
      expansion: {},
      isSessionVisible: () => true,
    })
    expect(collapsedWorkspace.rows.map(row => row.key)).toEqual(['group:g', 'workspace:w1'])
    expect(markerTopForSlot(collapsedWorkspace, { parent: { kind: 'workspace', id: 'w1' }, index: 0 })).toBe(72)
  })
})

describe('flat search layout and visible row window', () => {
  it('stacks flat search rows and computes the viewport slice with overscan', () => {
    const layout = layoutSearchResults(
      Array.from({ length: 10 }, (_, index) => ({ id: `s${index}`, ...(index === 0 ? { workspaceId: 'w1' } : {}) })),
    )
    expect(layout.rows[0]?.key).toBe('session:s0')
    expect(layout.rows[0]?.workspaceId).toBe('w1')
    expect(layout.rows[9]?.top).toBe(9 * SESSION_ROW_HEIGHT)
    expect(layout.totalHeight).toBe(10 * SESSION_ROW_HEIGHT)
    expect(layout.boundaries.size).toBe(0)

    expect(visibleRowRange(layout.rows, 0, 100, 2)).toEqual({ start: 0, end: 5 })
    expect(visibleRowRange(layout.rows, 34, 100, 2)).toEqual({ start: 0, end: 6 })
    expect(visibleRowRange(layout.rows, 10_000, 100, 2)).toEqual({ start: 5, end: 10 })
    expect(visibleRowRange([], 0, 100, 2)).toEqual({ start: 0, end: 0 })
  })
})
