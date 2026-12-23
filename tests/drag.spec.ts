import { describe, expect, it } from 'vitest'
import type { GroupDocument, TreeNodeRef } from '../src/shared/contract.ts'
import {
  dropZoneAt,
  markerBoundaryForSlot,
  resolveDropSlot,
  resolveRootEndSlot,
  sessionDropSideAt,
  type DragSource,
} from '../src/client/drag.ts'

function baseDoc(): GroupDocument {
  return {
    revision: 1,
    groups: [
      { id: 'g-work', name: 'Work' },
      { id: 'g-child', name: 'Child' },
      { id: 'sg', name: 'Session group' },
    ],
    orders: {
      '': [
        { kind: 'group', id: 'g-work' },
        { kind: 'workspace', id: 'w1' },
        { kind: 'workspace', id: 'w2' },
        { kind: 'session', id: 'u1' },
      ],
      'group:g-work': [
        { kind: 'group', id: 'g-child' },
        { kind: 'workspace', id: 'w3' },
      ],
      'workspace:w1': [
        { kind: 'group', id: 'sg' },
        { kind: 'session', id: 's1' },
        { kind: 'session', id: 's2' },
      ],
      'group:sg': [
        { kind: 'session', id: 's3' },
        { kind: 'session', id: 's4' },
      ],
      'workspace:w2': [{ kind: 'session', id: 's5' }],
    },
  }
}

const ws = (id: string): TreeNodeRef => ({ kind: 'workspace', id })
const grp = (id: string): TreeNodeRef => ({ kind: 'group', id })
const ses = (id: string): TreeNodeRef => ({ kind: 'session', id })

function owned(id: string, owner: string): DragSource {
  return { ref: ses(id), sessionOwner: owner }
}

function unowned(id: string): DragSource {
  return { ref: ses(id) }
}

function resolve(
  doc: GroupDocument,
  source: DragSource,
  target: TreeNodeRef,
  offsetY: number,
  options: { height?: number; targetExpanded?: boolean } = {},
) {
  return resolveDropSlot(doc, source, target, {
    offsetY,
    height: options.height ?? 34,
    targetExpanded: options.targetExpanded ?? true,
  })
}

describe('drop geometry math', () => {
  it('splits rows into before/into/after thirds and upper/lower halves', () => {
    expect(dropZoneAt(0, 34)).toBe('before')
    expect(dropZoneAt(34 * 0.29, 34)).toBe('before')
    expect(dropZoneAt(34 * 0.3, 34)).toBe('into')
    expect(dropZoneAt(34 * 0.7, 34)).toBe('into')
    expect(dropZoneAt(34 * 0.71, 34)).toBe('after')
    expect(dropZoneAt(-5, 0)).toBe('before')
    expect(dropZoneAt(40, 34)).toBe('after')
    expect(sessionDropSideAt(0, 32)).toBe('before')
    expect(sessionDropSideAt(15.9, 32)).toBe('before')
    expect(sessionDropSideAt(16, 32)).toBe('after')
    expect(sessionDropSideAt(31, 32)).toBe('after')
    expect(sessionDropSideAt(0, 0)).toBe('before')
  })
})

describe('sibling, container and mixed target resolution', () => {
  it('resolves leaf session siblings before/after with final indices', () => {
    const doc = baseDoc()
    // s2 before s1 inside workspace w1: [sg, s1, s2] -> final index 1.
    expect(resolve(doc, owned('s2', 'w1'), ses('s1'), 4, { height: 32 })).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 1,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    // s2 after s1: final index 2 (no-op at the end).
    expect(resolve(doc, owned('s2', 'w1'), ses('s1'), 28, { height: 32 })).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 2,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
  })

  it('uses thirds when a group can be both sibling and container', () => {
    const doc = baseDoc()
    const source = owned('s2', 'w1')
    // before sg in workspace root: target index 0, source at 2 -> final 0.
    expect(resolve(doc, source, grp('sg'), 0)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    // middle -> into sg at its first child (depth 2).
    expect(resolve(doc, source, grp('sg'), 17)).toEqual({
      parent: { kind: 'group', id: 'sg' },
      index: 0,
      depth: 2,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    // after sg: target index 0 + 1, source not under workspace? source is under
    // workspace at index 2 > target, so no adjustment -> final 1.
    expect(resolve(doc, source, grp('sg'), 33)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 1,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
  })

  it('treats a workspace target as container-only for an owned session', () => {
    const doc = baseDoc()
    // s1 is a direct child of w1: moving to the container end removes it first.
    expect(resolve(doc, owned('s1', 'w1'), ws('w1'), 4)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    expect(resolve(doc, owned('s1', 'w1'), ws('w1'), 30)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 2,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    // Nested session s3 (not a direct child) moves to workspace end index 3.
    expect(resolve(doc, owned('s3', 'w1'), ws('w1'), 30)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 3,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
  })

  it('maps a collapsed or empty container target to its first child slot', () => {
    const doc = baseDoc()
    expect(resolve(doc, owned('s1', 'w1'), ws('w1'), 30, { targetExpanded: false })).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    // w3 is an empty workspace; container-only with owner unowned session is
    // mixed because root sibling is valid too. Middle still enters index 0.
    expect(resolve(doc, unowned('u1'), ws('w3'), 10)).toEqual({
      parent: { kind: 'workspace', id: 'w3' },
      index: 0,
      depth: 2,
      workspaceId: 'w3',
      requiresConfirm: true,
    })
    // Target workspace-level group for unowned session: sibling-only at root.
    expect(resolve(doc, unowned('u1'), grp('g-work'), 4)).toEqual({
      parent: { kind: 'root' },
      index: 0,
      depth: 0,
      requiresConfirm: false,
    })
  })

  it('resolves unowned session root sorting and cross-workspace confirmation', () => {
    const doc = baseDoc()
    // u1 before w1 at root (target index 1, source at 3 -> final 1).
    expect(resolve(doc, unowned('u1'), ws('w1'), 4)).toEqual({
      parent: { kind: 'root' },
      index: 1,
      depth: 0,
      requiresConfirm: false,
    })
    // middle of w1: drop into w1's first movable position -> move confirmation.
    expect(resolve(doc, unowned('u1'), ws('w1'), 17)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: true,
    })
    // after w1 at root: final index 2.
    expect(resolve(doc, unowned('u1'), ws('w1'), 33)).toEqual({
      parent: { kind: 'root' },
      index: 2,
      depth: 0,
      requiresConfirm: false,
    })
  })

  it('marks cross-workspace session drops on any legal target and requires confirmation', () => {
    const doc = baseDoc()
    // Owned s1 from w1 onto session s5 in w2: before s5 at w2 root.
    expect(resolve(doc, owned('s1', 'w1'), ses('s5'), 4, { height: 32 })).toEqual({
      parent: { kind: 'workspace', id: 'w2' },
      index: 0,
      depth: 1,
      workspaceId: 'w2',
      requiresConfirm: true,
    })
    // Owned s1 onto w2 workspace row container-only.
    expect(resolve(doc, owned('s1', 'w1'), ws('w2'), 30)).toEqual({
      parent: { kind: 'workspace', id: 'w2' },
      index: 1,
      depth: 1,
      workspaceId: 'w2',
      requiresConfirm: true,
    })
    // Unowned session onto session group sg in w1: thirds around/in group.
    expect(resolve(doc, unowned('u1'), grp('sg'), 17)).toEqual({
      parent: { kind: 'group', id: 'sg' },
      index: 0,
      depth: 2,
      workspaceId: 'w1',
      requiresConfirm: true,
    })
  })

  it('resolves workspace and workspace-group movement among allowed contexts', () => {
    const doc = baseDoc()
    // Workspace w2 onto workspace w1: sibling-only halves under root.
    expect(resolve(doc, { ref: ws('w2') }, ws('w1'), 4)).toEqual({
      parent: { kind: 'root' },
      index: 1,
      depth: 0,
      requiresConfirm: false,
    })
    // Workspace w1 onto workspace-level group g-work: thirds.
    // root [g-work(0), w1(1), w2(2), u1(3)], dragging w1 (index1) into g-work.
    expect(resolve(doc, { ref: ws('w1') }, grp('g-work'), 17)).toEqual({
      parent: { kind: 'group', id: 'g-work' },
      index: 0,
      depth: 1,
      requiresConfirm: false,
    })
    expect(resolve(doc, { ref: ws('w1') }, grp('g-work'), 0)).toEqual({
      parent: { kind: 'root' },
      index: 0,
      depth: 0,
      requiresConfirm: false,
    })
    // Workspace-level group g-work onto workspace w1: sibling-only at root.
    expect(resolve(doc, { ref: grp('g-work') }, ws('w1'), 30)).toEqual({
      parent: { kind: 'root' },
      index: 1,
      depth: 0,
      requiresConfirm: false,
    })
    // Session-level group sg onto workspace w1: container-only.
    expect(resolve(doc, { ref: grp('sg') }, ws('w1'), 4)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
    expect(resolve(doc, { ref: grp('sg') }, ws('w1'), 30)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 2,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
  })

  it('rejects illegal targets, cross-boundary group moves and cycles without slots', () => {
    const doc = baseDoc()
    // Same node cannot target itself.
    expect(resolve(doc, { ref: grp('sg') }, grp('sg'), 17)).toBeUndefined()
    // Workspace-level group cannot enter a session-level group or workspace.
    expect(resolve(doc, { ref: grp('g-work') }, grp('sg'), 17)).toBeUndefined()
    expect(resolve(doc, { ref: grp('g-work') }, grp('g-child'), 17)).toBeUndefined()
    // Session-level group cannot leave its workspace or enter another.
    expect(resolve(doc, { ref: grp('sg') }, ws('w2'), 17)).toBeUndefined()
    expect(resolve(doc, { ref: grp('sg') }, grp('g-work'), 17)).toBeUndefined()
    // Owned session cannot enter a workspace-level group.
    expect(resolve(doc, owned('s1', 'w1'), grp('g-work'), 17)).toBeUndefined()
    // Owned session cannot use an unowned root session as a sibling target.
    expect(resolve(doc, owned('s1', 'w1'), ses('u1'), 4, { height: 32 })).toBeUndefined()
    // Workspace cannot enter a workspace node or session group.
    expect(resolve(doc, { ref: ws('w1') }, ws('w2'), 4)).toEqual({
      parent: { kind: 'root' },
      index: 1,
      depth: 0,
      requiresConfirm: false,
    })
    expect(resolve(doc, { ref: ws('w1') }, grp('sg'), 17)).toBeUndefined()
    // Missing source/target are invalid.
    expect(resolve(doc, owned('missing', 'w1'), ses('s1'), 4)).toBeUndefined()
    expect(resolve(doc, owned('s1', 'w1'), ses('missing'), 4)).toBeUndefined()
  })

  it('rejects session-level group targets that would form a cycle', () => {
    const doc = baseDoc()
    // Add a nested session group under sg.
    doc.groups.push({ id: 'sg-child', name: 'Nested' })
    doc.orders['group:sg'] = [
      { kind: 'group', id: 'sg-child' },
      { kind: 'session', id: 's3' },
      { kind: 'session', id: 's4' },
    ]
    doc.orders['group:sg-child'] = [{ kind: 'session', id: 's6' }]
    expect(resolve(doc, { ref: grp('sg') }, grp('sg-child'), 17)).toBeUndefined()
    expect(resolve(doc, { ref: grp('sg') }, grp('sg-child'), 0)).toBeUndefined()
    // Child group can move out to workspace root before sg.
    expect(resolve(doc, { ref: grp('sg-child') }, grp('sg'), 0)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
      depth: 1,
      workspaceId: 'w1',
      requiresConfirm: false,
    })
  })
})

describe('root tail resolution', () => {
  it('resolves root end slots only for legal root sources', () => {
    const doc = baseDoc()
    // Unowned root session is already the root tail: final index stays 3.
    expect(resolveRootEndSlot(doc, unowned('u1'))).toEqual({
      parent: { kind: 'root' },
      index: 3,
      depth: 0,
      requiresConfirm: false,
    })
    // Workspace moved to root tail: final index 3 (root length 4 - 1).
    expect(resolveRootEndSlot(doc, { ref: ws('w1') })).toEqual({
      parent: { kind: 'root' },
      index: 3,
      depth: 0,
      requiresConfirm: false,
    })
    // Workspace-level group can move to root tail.
    expect(resolveRootEndSlot(doc, { ref: grp('g-work') })).toEqual({
      parent: { kind: 'root' },
      index: 3,
      depth: 0,
      requiresConfirm: false,
    })
    // Owned session and session-level group cannot live at root.
    expect(resolveRootEndSlot(doc, owned('s1', 'w1'))).toBeUndefined()
    expect(resolveRootEndSlot(doc, { ref: grp('sg') })).toBeUndefined()
  })
})

describe('layout marker boundary mapping', () => {
  it('moves past-source same-parent slots to the following boundary in the original layout', () => {
    const doc = baseDoc()
    const source = owned('s1', 'w1')
    const afterSibling = resolve(doc, source, ses('s2'), 30)
    expect(afterSibling).toMatchObject({
      parent: { kind: 'workspace', id: 'w1' },
      index: 2,
    })
    expect(markerBoundaryForSlot(doc, source, afterSibling!)).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 3,
    })

    // At or before the source index the slot already names the right gap.
    expect(markerBoundaryForSlot(doc, source, {
      parent: { kind: 'workspace', id: 'w1' },
      index: 1,
    })).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 1,
    })
    expect(markerBoundaryForSlot(doc, source, {
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
    })).toEqual({
      parent: { kind: 'workspace', id: 'w1' },
      index: 0,
    })
  })

  it('keeps cross-parent slots unchanged and ignores a missing or absent source', () => {
    const doc = baseDoc()
    const source = owned('s1', 'w1')
    const crossParent = resolve(doc, source, ses('s5'), 30)
    expect(crossParent).toMatchObject({
      parent: { kind: 'workspace', id: 'w2' },
      index: 1,
    })
    expect(markerBoundaryForSlot(doc, source, crossParent!)).toEqual({
      parent: { kind: 'workspace', id: 'w2' },
      index: 1,
    })
    expect(markerBoundaryForSlot(doc, owned('missing', 'w1'), crossParent!)).toEqual({
      parent: { kind: 'workspace', id: 'w2' },
      index: 1,
    })
    expect(markerBoundaryForSlot(doc, null, crossParent!)).toEqual({
      parent: { kind: 'workspace', id: 'w2' },
      index: 1,
    })
  })
})
