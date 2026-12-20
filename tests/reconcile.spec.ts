import { describe, expect, it } from 'vitest'
import { emptyGroupDocument } from '../src/shared/contract.ts'
import { childrenOfParent } from '../src/shared/ordering.ts'
import {
  addGroup,
  insertNode,
  insertNodes,
  moveNode,
} from '../src/shared/operations.ts'
import {
  reconcileDocument,
  type LiveSession,
  type LiveWorkspace,
} from '../src/shared/reconcile.ts'

const root = { kind: 'root' } as const
const workspace = (id: string) => ({ kind: 'workspace' as const, id })
const group = (id: string) => ({ kind: 'group' as const, id })
const workspaceRef = (id: string) => ({ kind: 'workspace' as const, id })
const groupRef = (id: string) => ({ kind: 'group' as const, id })
const sessionRef = (id: string) => ({ kind: 'session' as const, id })

function live(id: string, sessionIds: string[] = []): LiveWorkspace {
  return { workspaceId: id, sessionIds }
}

function sessions(entries: Record<string, Partial<LiveSession>>): Map<string, LiveSession> {
  const map = new Map<string, LiveSession>()
  for (const [id, value] of Object.entries(entries)) {
    map.set(id, { blank: false, ...value })
  }
  return map
}

describe('reconcile default insertion and cleanup', () => {
  it('adds missing workspaces and sessions at first movable positions in natural order', () => {
    const result = reconcileDocument({
      doc: emptyGroupDocument(),
      workspaces: [live('w1', ['s1', 's2']), live('w2', ['s3'])],
      sessions: sessions({
        s1: {}, s2: {}, s3: {},
        blank: { blank: true },
        child: { origin: 'subagent' },
        u1: {}, u2: {},
      }),
      fillMissing: true,
    })
    expect(result.changed).toBe(true)
    expect(childrenOfParent(result.doc, root)).toEqual([
      workspaceRef('w1'),
      workspaceRef('w2'),
      sessionRef('u1'),
      sessionRef('u2'),
    ])
    expect(childrenOfParent(result.doc, workspace('w1'))).toEqual([sessionRef('s1'), sessionRef('s2')])
    expect(childrenOfParent(result.doc, workspace('w2'))).toEqual([sessionRef('s3')])
    // Blank placeholders and subagent rows never enter persisted manual orders.
    expect(JSON.stringify(result.doc)).not.toContain('blank')
    expect(JSON.stringify(result.doc)).not.toContain('child')
  })

  it('prepends newly discovered workspaces ahead of existing root nodes', () => {
    let doc = emptyGroupDocument()
    doc = addGroup(doc, { id: 'projects', parent: root, name: 'Projects' }).doc
    const result = reconcileDocument({
      doc,
      workspaces: [live('w1')],
      sessions: sessions({}),
      fillMissing: true,
    })
    expect(childrenOfParent(result.doc, root)).toEqual([workspaceRef('w1'), groupRef('projects')])
    expect(result.doc.orders['']).toEqual([workspaceRef('w1'), groupRef('projects')])
  })

  it('preserves an existing valid manual order when nothing changed', () => {
    let doc = emptyGroupDocument()
    doc = addGroup(doc, { id: 'g', parent: root, name: 'G' }).doc
    doc = insertNode(doc, workspaceRef('w1'), root, 1)
    doc = insertNode(doc, workspaceRef('w2'), root, 2)
    doc = insertNode(doc, sessionRef('u1'), root, 3)
    doc = insertNode(doc, workspaceRef('w1'), root, 1) // no-op guard
    doc = addGroup(doc, { id: 'sg', parent: workspace('w1'), name: 'S' }).doc
    doc = insertNodes(doc, workspace('w1'), 0, [sessionRef('s1'), sessionRef('s2')])
    doc = moveNode(doc, sessionRef('s2'), group('sg'), 0)
    const result = reconcileDocument({
      doc,
      workspaces: [live('w1', ['s1', 's2']), live('w2')],
      sessions: sessions({ s1: {}, s2: {}, u1: {} }),
      fillMissing: true,
    })
    expect(result.changed).toBe(false)
    expect(result.doc).toBe(doc)
    // Idempotent second pass.
    const again = reconcileDocument({
      doc: result.doc,
      workspaces: [live('w1', ['s1', 's2']), live('w2')],
      sessions: sessions({ s1: {}, s2: {}, u1: {} }),
      fillMissing: true,
    })
    expect(again.changed).toBe(false)
  })

  it('appends sessions from a vanished workspace to the root tail and clears its groups', () => {
    let doc = emptyGroupDocument()
    doc = addGroup(doc, { id: 'projects', parent: root, name: 'Projects' }).doc
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = addGroup(doc, { id: 'sg', parent: workspace('w1'), name: 'Sessions' }).doc
    doc = addGroup(doc, { id: 'deep', parent: group('sg'), name: 'Deep' }).doc
    doc = insertNodes(doc, workspace('w1'), 0, [sessionRef('s-root')])
    doc = insertNodes(doc, group('sg'), 0, [sessionRef('s-a')])
    doc = insertNodes(doc, group('deep'), 0, [sessionRef('s-b')])
    doc = insertNode(doc, sessionRef('u1'), root, 0)
    // root: [u1, w1, projects] after head insertion of u1; remove w1 -> [u1, projects] + sessions tail.
    const result = reconcileDocument({
      doc,
      workspaces: [],
      sessions: sessions({ 's-root': {}, 's-a': {}, 's-b': {}, u1: {} }),
      fillMissing: true,
    })
    expect(childrenOfParent(result.doc, root)).toEqual([
      sessionRef('u1'),
      groupRef('projects'),
      sessionRef('s-root'),
      sessionRef('s-a'),
      sessionRef('s-b'),
    ])
    expect(result.doc.groups.map(entry => entry.id)).toEqual(['projects'])
    expect(result.doc.orders['group:sg']).toBeUndefined()
    expect(result.doc.orders['group:deep']).toBeUndefined()
  })

  it('prunes missing sessions and blank/subagent references, and corrects ownership conflicts', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNode(doc, workspaceRef('w2'), root, 1)
    doc = addGroup(doc, { id: 'sg', parent: workspace('w1'), name: 'S' }).doc
    doc = insertNodes(doc, workspace('w1'), 0, [sessionRef('s-moved'), sessionRef('s-blank'), sessionRef('s-gone')])
    doc = insertNodes(doc, group('sg'), 0, [sessionRef('s-keep'), sessionRef('s-child')])
    const result = reconcileDocument({
      doc,
      workspaces: [live('w1', ['s-keep']), live('w2', ['s-moved'])],
      sessions: sessions({
        's-keep': {},
        's-moved': {},
        's-blank': { blank: true },
        's-child': { origin: 'subagent' },
      }),
      fillMissing: true,
    })
    expect(childrenOfParent(result.doc, group('sg'))).toEqual([sessionRef('s-keep')])
    expect(childrenOfParent(result.doc, workspace('w1'))).toEqual([groupRef('sg')])
    expect(childrenOfParent(result.doc, workspace('w2'))).toEqual([sessionRef('s-moved')])
    expect(JSON.stringify(result.doc)).not.toContain('s-gone')
    expect(JSON.stringify(result.doc)).not.toContain('s-blank')
    expect(JSON.stringify(result.doc)).not.toContain('s-child')
  })

  it('keeps only owner-consistent sessions when the caller cannot enumerate sessions', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNodes(doc, workspace('w1'), 0, [sessionRef('s1'), sessionRef('s2')])
    doc = insertNode(doc, sessionRef('u-old'), root, 0)
    const result = reconcileDocument({
      doc,
      workspaces: [live('w1', ['s1'])],
      fillMissing: true,
    })
    // s2 is not owned by any live workspace but was placed inside w1 -> removed.
    // s1 stays under its owner; u-old stays at root as unowned.
    expect(childrenOfParent(result.doc, workspace('w1'))).toEqual([sessionRef('s1')])
    expect(childrenOfParent(result.doc, root)).toEqual([sessionRef('u-old'), workspaceRef('w1')])
  })

  it('adds missing workspaces but not sessions when sessions are unknown', () => {
    const result = reconcileDocument({
      doc: emptyGroupDocument(),
      workspaces: [live('w1', ['s1'])],
      fillMissing: true,
    })
    expect(childrenOfParent(result.doc, root)).toEqual([workspaceRef('w1')])
    expect(childrenOfParent(result.doc, workspace('w1'))).toEqual([])
  })

  it('skips all additions in prune-only mode while still cleaning vanished workspaces', () => {
    let doc = emptyGroupDocument()
    doc = addGroup(doc, { id: 'g', parent: root, name: 'G' }).doc
    doc = insertNode(doc, workspaceRef('w1'), root, 1)
    doc = insertNode(doc, workspaceRef('w2'), root, 2)
    doc = insertNodes(doc, workspace('w1'), 0, [sessionRef('s1')])
    const result = reconcileDocument({
      doc,
      workspaces: [live('w2')],
      sessions: sessions({ s1: {} }),
      fillMissing: false,
    })
    expect(childrenOfParent(result.doc, root)).toEqual([groupRef('g'), workspaceRef('w2'), sessionRef('s1')])
    // Fill-missing would have inserted missing owned sessions; fillMissing false
    // leaves w2 empty and keeps the moved-to-root session untouched.
    expect(childrenOfParent(result.doc, workspace('w2'))).toEqual([])
  })

  it('repairs a session placed under the wrong workspace when a new workspace owns it', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNode(doc, workspaceRef('w2'), root, 1)
    doc = insertNodes(doc, workspace('w1'), 0, [sessionRef('s1')])
    const result = reconcileDocument({
      doc,
      workspaces: [live('w1'), live('w2', ['s1'])],
      sessions: sessions({ s1: {} }),
      fillMissing: true,
    })
    expect(childrenOfParent(result.doc, workspace('w1'))).toEqual([])
    expect(childrenOfParent(result.doc, workspace('w2'))).toEqual([sessionRef('s1')])
  })
})
