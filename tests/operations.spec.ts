import { describe, expect, it } from 'vitest'
import { emptyGroupDocument, type GroupDocument, type TreeNodeRef, type TreeParent } from '../src/shared/contract.ts'
import { childrenOfParent, indexTree, nodeKey } from '../src/shared/ordering.ts'
import {
  addGroup,
  canMoveNode,
  deleteGroup,
  insertNode,
  insertNodes,
  moveNode,
  placeSession,
  removeSessions,
  removeWorkspace,
  renameGroup,
} from '../src/shared/operations.ts'

const root: TreeParent = { kind: 'root' }
const groupParent = (id: string): TreeParent => ({ kind: 'group', id })
const workspaceParent = (id: string): TreeParent => ({ kind: 'workspace', id })
const groupRef = (id: string): TreeNodeRef => ({ kind: 'group', id })
const workspaceRef = (id: string): TreeNodeRef => ({ kind: 'workspace', id })
const sessionRef = (id: string): TreeNodeRef => ({ kind: 'session', id })

function addRootGroup(doc: GroupDocument, id: string): GroupDocument {
  return addGroup(doc, { id, parent: root, name: id }).doc
}

describe('generic group lifecycle and default positions', () => {
  it('inserts new groups at the first movable position of their parent', () => {
    let doc = emptyGroupDocument()
    doc = addRootGroup(doc, 'g1')
    expect(childrenOfParent(doc, root)).toEqual([groupRef('g1')])
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    expect(childrenOfParent(doc, root)).toEqual([workspaceRef('w1'), groupRef('g1')])
    doc = addGroup(doc, { id: 'g2', parent: root, name: 'G2' }).doc
    expect(childrenOfParent(doc, root)).toEqual([groupRef('g2'), workspaceRef('w1'), groupRef('g1')])
    doc = addGroup(doc, { id: 'child', parent: groupParent('g2'), name: 'Child' }).doc
    expect(childrenOfParent(doc, groupParent('g2'))).toEqual([groupRef('child')])
  })

  it('derives a group role from the chosen parent and rejects invalid parents', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = addGroup(doc, { id: 'work', parent: root, name: 'Work' }).doc
    doc = addGroup(doc, { id: 'sessions', parent: workspaceParent('w1'), name: 'Sessions' }).doc
    const index = indexTree(doc)
    expect(index.groupRoles.get('work')).toBe('workspace')
    expect(index.groupRoles.get('sessions')).toBe('session')
    expect(index.groupWorkspaces.get('sessions')).toBe('w1')
    expect(addGroup(doc, { id: 'bad', parent: workspaceParent('missing'), name: 'Bad' }).doc).toBe(doc)
    expect(addGroup(doc, { id: 'bad', parent: groupParent('missing'), name: 'Bad' }).doc).toBe(doc)
    expect(addGroup(doc, { id: 'bad', parent: root, name: '   ' }).doc).toBe(doc)
    expect(addGroup(doc, { id: 'work', parent: root, name: 'Duplicate' }).doc).toBe(doc)
  })

  it('renames one group and ignores blank or missing groups', () => {
    let doc = addRootGroup(emptyGroupDocument(), 'g')
    const renamed = renameGroup(doc, 'g', '  Renamed  ')
    expect(renamed.groups).toEqual([{ id: 'g', name: 'Renamed' }])
    expect(renameGroup(renamed, 'g', '   ')).toBe(renamed)
    expect(renameGroup(renamed, 'missing', 'Other')).toBe(renamed)
    doc = renamed
    expect(doc.groups[0]?.name).toBe('Renamed')
  })

  it('deletes a group while promoting its direct children in place', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w0'), root, 0)
    doc = addGroup(doc, { id: 'g', parent: root, name: 'Group' }).doc
    doc = insertNode(doc, workspaceRef('w1'), root, 2)
    // root is now [g, w0, w1] after default-head insertion of g.
    expect(childrenOfParent(doc, root)).toEqual([groupRef('g'), workspaceRef('w0'), workspaceRef('w1')])
    doc = addGroup(doc, { id: 'inner', parent: groupParent('g'), name: 'Inner' }).doc
    doc = insertNode(doc, workspaceRef('w2'), groupParent('g'), 0)
    doc = insertNode(doc, workspaceRef('w3'), groupParent('g'), 2)
    expect(childrenOfParent(doc, groupParent('g'))).toEqual([
      workspaceRef('w2'),
      groupRef('inner'),
      workspaceRef('w3'),
    ])
    const next = deleteGroup(doc, 'g')
    expect(next.groups.map(group => group.id)).toEqual(['inner'])
    expect(next.orders['group:g']).toBeUndefined()
    expect(childrenOfParent(next, root)).toEqual([
      workspaceRef('w2'),
      groupRef('inner'),
      workspaceRef('w3'),
      workspaceRef('w0'),
      workspaceRef('w1'),
    ])
    // Nested group keeps its own subtree.
    let deep = emptyGroupDocument()
    deep = addRootGroup(deep, 'outer')
    deep = addGroup(deep, { id: 'inner', parent: groupParent('outer'), name: 'Inner' }).doc
    deep = insertNode(deep, workspaceRef('w-deep'), groupParent('inner'), 0)
    deep = deleteGroup(deep, 'outer')
    expect(childrenOfParent(deep, root)).toEqual([groupRef('inner')])
    expect(childrenOfParent(deep, groupParent('inner'))).toEqual([workspaceRef('w-deep')])
  })
})

describe('unified tree moves and boundaries', () => {
  it('reorders siblings using final insertion indices', () => {
    let doc = emptyGroupDocument()
    for (const id of ['w1', 'w2', 'w3']) doc = insertNode(doc, workspaceRef(id), root, 100)
    expect(childrenOfParent(doc, root)).toEqual([workspaceRef('w1'), workspaceRef('w2'), workspaceRef('w3')])
    const moved = moveNode(doc, workspaceRef('w3'), root, 1)
    expect(childrenOfParent(moved, root)).toEqual([workspaceRef('w1'), workspaceRef('w3'), workspaceRef('w2')])
    const movedFirst = moveNode(moved, workspaceRef('w1'), root, 2)
    expect(childrenOfParent(movedFirst, root)).toEqual([
      workspaceRef('w3'),
      workspaceRef('w2'),
      workspaceRef('w1'),
    ])
    expect(moveNode(movedFirst, workspaceRef('w3'), root, 0)).toBe(movedFirst)
  })

  it('moves workspaces and workspace-level groups among root/workspace-level groups only', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNode(doc, workspaceRef('w2'), root, 1)
    doc = addGroup(doc, { id: 'g1', parent: root, name: 'G1' }).doc
    doc = addGroup(doc, { id: 'g2', parent: root, name: 'G2' }).doc
    doc = addGroup(doc, { id: 'sg', parent: workspaceParent('w1'), name: 'Session group' }).doc
    const intoGroup = moveNode(doc, workspaceRef('w1'), groupParent('g1'), 0)
    expect(childrenOfParent(intoGroup, groupParent('g1'))).toEqual([workspaceRef('w1')])
    expect(childrenOfParent(intoGroup, root).some(ref => ref.kind === 'workspace' && ref.id === 'w1')).toBe(false)
    // Workspaces never enter workspaces/session groups.
    expect(moveNode(doc, workspaceRef('w1'), workspaceParent('w2'), 0)).toBe(doc)
    expect(moveNode(doc, workspaceRef('w1'), groupParent('sg'), 0)).toBe(doc)
    // Workspace-level groups move among root/workspace-level groups, never into workspaces.
    const groupMoved = moveNode(doc, groupRef('g2'), groupParent('g1'), 0)
    expect(childrenOfParent(groupMoved, groupParent('g1'))).toEqual([groupRef('g2')])
    expect(moveNode(doc, groupRef('g1'), workspaceParent('w1'), 0)).toBe(doc)
    // Session groups cannot leave their workspace or enter another workspace.
    expect(moveNode(doc, groupRef('sg'), root, 0)).toBe(doc)
    expect(moveNode(doc, groupRef('sg'), groupParent('g1'), 0)).toBe(doc)
    expect(moveNode(doc, groupRef('sg'), workspaceParent('w2'), 0)).toBe(doc)
    // Cycle rejection for nested groups.
    const nested = addGroup(doc, { id: 'sg-child', parent: groupParent('sg'), name: 'Child' }).doc
    expect(moveNode(nested, groupRef('sg'), groupParent('sg-child'), 0)).toBe(nested)
    expect(moveNode(nested, groupRef('sg'), groupParent('sg'), 0)).toBe(nested)
    expect(canMoveNode(nested, groupRef('sg'), groupParent('sg-child'))).toBe(false)
    expect(canMoveNode(nested, groupRef('sg'), workspaceParent('w1'))).toBe(true)
  })

  it('keeps session-level groups inside their own workspace while allowing reorder', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNode(doc, workspaceRef('w2'), root, 1)
    doc = addGroup(doc, { id: 'sg1', parent: workspaceParent('w1'), name: 'S1' }).doc
    doc = addGroup(doc, { id: 'sg2', parent: groupParent('sg1'), name: 'S2' }).doc
    doc = addGroup(doc, { id: 'other', parent: workspaceParent('w2'), name: 'Other' }).doc
    const reordered = moveNode(doc, groupRef('sg2'), workspaceParent('w1'), 0)
    expect(childrenOfParent(reordered, workspaceParent('w1'))).toEqual([groupRef('sg2'), groupRef('sg1')])
    expect(childrenOfParent(reordered, groupParent('sg1'))).toEqual([])
    expect(moveNode(doc, groupRef('sg1'), groupParent('other'), 0)).toBe(doc)
    expect(moveNode(doc, groupRef('sg1'), groupParent('sg2'), 0)).toBe(doc)
    expect(canMoveNode(doc, groupRef('sg1'), workspaceParent('w1'))).toBe(true)
    expect(canMoveNode(doc, groupRef('sg1'), workspaceParent('w2'))).toBe(false)
  })

  it('places sessions under root/workspace/session groups and removes old placement', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNode(doc, workspaceRef('w2'), root, 1)
    doc = addGroup(doc, { id: 'sg', parent: workspaceParent('w1'), name: 'Group' }).doc
    doc = insertNodes(doc, workspaceParent('w1'), 0, [sessionRef('s1'), sessionRef('s2')])
    doc = placeSession(doc, 's1', groupParent('sg'), 0)
    expect(childrenOfParent(doc, workspaceParent('w1'))).toEqual([sessionRef('s2'), groupRef('sg')])
    expect(childrenOfParent(doc, groupParent('sg'))).toEqual([sessionRef('s1')])
    // Moving a session as a sibling within the same workspace order.
    const moved = moveNode(doc, sessionRef('s1'), workspaceParent('w1'), 0)
    expect(childrenOfParent(moved, workspaceParent('w1'))).toEqual([
      sessionRef('s1'),
      sessionRef('s2'),
      groupRef('sg'),
    ])
    expect(childrenOfParent(moved, groupParent('sg'))).toEqual([])
    // Cross-workspace placement is allowed structurally and clears old placement.
    const cross = placeSession(doc, 's1', workspaceParent('w2'), 0)
    expect(childrenOfParent(cross, workspaceParent('w2'))).toEqual([sessionRef('s1')])
    expect(childrenOfParent(cross, groupParent('sg'))).toEqual([])
    // Inserting a session that was not present also works; workspace-level group rejects.
    const added = placeSession(doc, 's3', workspaceParent('w1'), 99)
    expect(childrenOfParent(added, workspaceParent('w1'))).toEqual([
      sessionRef('s2'),
      groupRef('sg'),
      sessionRef('s3'),
    ])
    const rootSession = placeSession(doc, 'unowned', root, 0)
    expect(childrenOfParent(rootSession, root)[0]).toEqual(sessionRef('unowned'))
    doc = addGroup(doc, { id: 'wg', parent: root, name: 'WG' }).doc
    expect(placeSession(doc, 's4', groupParent('wg'), 0)).toBe(doc)
    expect(canMoveNode(doc, sessionRef('s1'), workspaceParent('w2'))).toBe(true)
  })

  it('removes deleted session references across all lists while keeping empty groups', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = addGroup(doc, { id: 'sg', parent: workspaceParent('w1'), name: 'Group' }).doc
    doc = insertNodes(doc, workspaceParent('w1'), 0, [sessionRef('s1'), sessionRef('s2')])
    doc = insertNodes(doc, groupParent('sg'), 0, [sessionRef('s3')])
    doc = insertNode(doc, sessionRef('u1'), root, 0)
    const next = removeSessions(doc, ['s1', 's3', 'u1'])
    expect(next.groups).toEqual(doc.groups)
    expect(childrenOfParent(next, workspaceParent('w1'))).toEqual([sessionRef('s2'), groupRef('sg')])
    expect(next.orders['group:sg']).toBeUndefined()
    expect(childrenOfParent(next, root)).toEqual([workspaceRef('w1')])
    expect(removeSessions(next, ['missing'])).toBe(next)
  })

  it('rejects invalid batch insertions without mutating the document', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    expect(insertNodes(doc, workspaceParent('w1'), 0, [sessionRef('s1'), sessionRef('s1')])).toBe(doc)
    expect(insertNodes(doc, workspaceParent('w1'), 0, [sessionRef('s1'), workspaceRef('w2')])).toBe(doc)
    expect(insertNode(doc, workspaceRef('w1'), root, 0)).toBe(doc)
    expect(insertNode(doc, { kind: 'group', id: 'missing' }, root, 0)).toBe(doc)
    expect(insertNode(doc, sessionRef('s1'), workspaceParent('w1'), 0)).toEqual(
      insertNodes(doc, workspaceParent('w1'), 0, [sessionRef('s1')]),
    )
  })
})

describe('workspace removal', () => {
  it('clears the workspace session-group tree and appends its sessions to the root tail', () => {
    let doc = emptyGroupDocument()
    doc = insertNode(doc, workspaceRef('w1'), root, 0)
    doc = insertNode(doc, workspaceRef('w2'), root, 1)
    doc = addGroup(doc, { id: 'root-group', parent: root, name: 'Projects' }).doc
    doc = insertNode(doc, workspaceRef('w3'), root, 0)
    // root order: [w3, root-group, w1, w2] (root-group was inserted at head then w3 at head)
    expect(childrenOfParent(doc, root)).toEqual([
      workspaceRef('w3'),
      groupRef('root-group'),
      workspaceRef('w1'),
      workspaceRef('w2'),
    ])
    doc = addGroup(doc, { id: 'sg1', parent: workspaceParent('w1'), name: 'S1' }).doc
    doc = addGroup(doc, { id: 'sg2', parent: groupParent('sg1'), name: 'S2' }).doc
    doc = insertNodes(doc, workspaceParent('w1'), 0, [sessionRef('s-root')])
    doc = insertNodes(doc, groupParent('sg1'), 0, [sessionRef('s-a')])
    doc = insertNodes(doc, groupParent('sg2'), 0, [sessionRef('s-b')])
    doc = insertNode(doc, sessionRef('u1'), root, 0)
    // Root order now starts with unowned u1.
    const next = removeWorkspace(doc, 'w1')
    expect(next.groups.map(group => group.id)).toEqual(['root-group'])
    expect(next.orders['workspace:w1']).toBeUndefined()
    expect(next.orders['group:sg1']).toBeUndefined()
    expect(next.orders['group:sg2']).toBeUndefined()
    const rootRefs = childrenOfParent(next, root)
    expect(rootRefs).toEqual([
      sessionRef('u1'),
      workspaceRef('w3'),
      groupRef('root-group'),
      workspaceRef('w2'),
      sessionRef('s-root'),
      sessionRef('s-a'),
      sessionRef('s-b'),
    ])
    expect(removeWorkspace(next, 'missing')).toBe(next)
    expect(indexTree(next).locations.has(nodeKey(workspaceRef('w1')))).toBe(false)
  })
})
