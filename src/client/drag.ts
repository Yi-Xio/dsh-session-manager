/**
 * Pure unified drop-slot resolution.
 *
 * Every legal drag resolves to one exact `parent + index + depth` slot rather
 * than an abstract "into" gesture. Geometry only selects between the legal
 * sibling/container outcomes; invalid targets return `undefined` so no
 * indicator is drawn and no action can run from them.
 */
import {
  ROOT_ORDER_KEY,
  sameNodeRef,
  sameParent,
  type GroupDocument,
  type TreeNodeRef,
  type TreeParent,
} from '../shared/contract.ts'
import {
  childDepth,
  childrenOfParent,
  indexTree,
  nodeKey,
  workspaceIdOfParent,
  type TreeIndex,
} from '../shared/ordering.ts'
import { canMoveNode } from '../shared/operations.ts'

/** Where a pointer sits on a row that supports before / into / after. */
export type DropZone = 'before' | 'into' | 'after'

/** The dragging node and its live official facts. */
export interface DragSource {
  ref: TreeNodeRef
  /** Official workspace owner for a session; `undefined` means unowned. */
  sessionOwner?: string
}

/** One resolved drop position in the unified tree. */
export interface DropSlot {
  parent: TreeParent
  /** Final child index in the target parent after removing the source. */
  index: number
  /** Indentation depth of the insertion line. */
  depth: number
  /** Effective workspace scope of the target slot, when inside a workspace. */
  workspaceId?: string
  /** Whether the drop changes a session's official workspace ownership. */
  requiresConfirm: boolean
}

/** Row geometry input for one dragover/drop hit test. */
export interface DropGeometry {
  offsetY: number
  height: number
  /** Whether the target container is currently expanded. */
  targetExpanded: boolean
}

/** Split a row into before / middle / after thirds. */
export function dropZoneAt(offsetY: number, height: number): DropZone {
  const safeHeight = Math.max(1, height)
  const ratio = offsetY / safeHeight
  if (ratio < 0.3) return 'before'
  if (ratio > 0.7) return 'after'
  return 'into'
}

/** Split a row into upper / lower halves. */
export function sessionDropSideAt(offsetY: number, height: number): 'before' | 'after' {
  return offsetY / Math.max(1, height) < 0.5 ? 'before' : 'after'
}

/**
 * Whether a drag source may be placed under one parent.
 *
 * Non-session nodes use the tree's role/scope/cycle rules. Session placement
 * additionally checks official ownership: an owned session can only stay
 * inside that workspace, while an unowned session can sort at the root or move
 * into a workspace/session-level group (which requires confirmation).
 */
function canPlaceSource(
  doc: GroupDocument,
  treeIndex: TreeIndex,
  source: DragSource,
  parent: TreeParent,
): boolean {
  if (!treeIndex.locations.has(nodeKey(source.ref))) return false
  if (source.ref.kind !== 'session') return canMoveNode(doc, source.ref, parent, treeIndex)
  if (parent.kind === 'root') return source.sessionOwner === undefined
  if (parent.kind === 'workspace') return true
  return parent.kind === 'group' && treeIndex.groupRoles.get(parent.id) === 'session'
}

/** Build one exact slot and derive its depth/scope/confirmation flag. */
function makeSlot(
  treeIndex: TreeIndex,
  source: DragSource,
  parent: TreeParent,
  index: number,
): DropSlot {
  const workspaceId = workspaceIdOfParent(treeIndex, parent)
  const requiresConfirm = source.ref.kind === 'session'
    && workspaceId !== undefined
    && source.sessionOwner !== workspaceId
  return {
    parent,
    index,
    depth: childDepth(treeIndex, parent),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    requiresConfirm,
  }
}

/** Final end index of a container parent after removing a direct source child. */
function containerEndIndex(
  doc: GroupDocument,
  sourceLocationParent: TreeParent,
  containerParent: TreeParent,
): number {
  const children = childrenOfParent(doc, containerParent)
  return Math.max(0, children.length - (sameParent(sourceLocationParent, containerParent) ? 1 : 0))
}

/**
 * Resolve one row dragover/drop into an exact drop slot.
 * @param doc - current unified tree document.
 * @param source - dragging node and session ownership.
 * @param target - row under the pointer.
 * @param geometry - pointer offset, row height and container expansion.
 * @returns the exact slot, or `undefined` when the target is invalid.
 */
export function resolveDropSlot(
  doc: GroupDocument,
  source: DragSource,
  target: TreeNodeRef,
  geometry: DropGeometry,
): DropSlot | undefined {
  const treeIndex = indexTree(doc)
  const sourceLocation = treeIndex.locations.get(nodeKey(source.ref))
  const targetLocation = treeIndex.locations.get(nodeKey(target))
  if (sourceLocation === undefined || targetLocation === undefined) return undefined
  if (sameNodeRef(source.ref, target)) return undefined

  const canSibling = canPlaceSource(doc, treeIndex, source, targetLocation.parent)
  let canContainer = false
  let containerParent: TreeParent | undefined
  if (target.kind === 'group' || target.kind === 'workspace') {
    containerParent = target.kind === 'group'
      ? { kind: 'group', id: target.id }
      : { kind: 'workspace', id: target.id }
    canContainer = canPlaceSource(doc, treeIndex, source, containerParent)
  }
  if (!canSibling && !canContainer) return undefined

  if (containerParent !== undefined) {
    const intoFirst = (): DropSlot => makeSlot(treeIndex, source, containerParent!, 0)
    const intoLast = (): DropSlot => makeSlot(
      treeIndex,
      source,
      containerParent!,
      containerEndIndex(doc, sourceLocation.parent, containerParent!),
    )
    const siblingBefore = (): DropSlot => makeSlot(
      treeIndex,
      source,
      targetLocation.parent,
      siblingIndexFor(doc, sourceLocation.parent, source.ref, target, targetLocation.parent, 'before'),
    )
    const siblingAfter = (): DropSlot => makeSlot(
      treeIndex,
      source,
      targetLocation.parent,
      siblingIndexFor(doc, sourceLocation.parent, source.ref, target, targetLocation.parent, 'after'),
    )

    if (canSibling && canContainer) {
      const zone = dropZoneAt(geometry.offsetY, geometry.height)
      if (zone === 'before') return siblingBefore()
      if (zone === 'after') return siblingAfter()
      return intoFirst()
    }
    if (canSibling) {
      const side = sessionDropSideAt(geometry.offsetY, geometry.height)
      return side === 'before' ? siblingBefore() : siblingAfter()
    }
    if (!geometry.targetExpanded) return intoFirst()
    const side = sessionDropSideAt(geometry.offsetY, geometry.height)
    return side === 'before' ? intoFirst() : intoLast()
  }

  // Leaf target: only sibling before/after is possible.
  const side = sessionDropSideAt(geometry.offsetY, geometry.height)
  return makeSlot(
    treeIndex,
    source,
    targetLocation.parent,
    siblingIndexFor(doc, sourceLocation.parent, source.ref, target, targetLocation.parent, side),
  )
}

/** Compute the final sibling insertion index accounting for source removal. */
function siblingIndexFor(
  doc: GroupDocument,
  sourceParent: TreeParent,
  source: TreeNodeRef,
  target: TreeNodeRef,
  targetParent: TreeParent,
  side: 'before' | 'after',
): number {
  const children = childrenOfParent(doc, targetParent)
  const targetIndex = children.findIndex(ref => sameNodeRef(ref, target))
  if (targetIndex === -1) return 0
  const sameParentList = sameParent(sourceParent, targetParent)
  const sourceIndex = sameParentList
    ? children.findIndex(ref => sameNodeRef(ref, source))
    : -1
  const adjustment = sameParentList && sourceIndex !== -1 && sourceIndex < targetIndex ? 1 : 0
  return side === 'before'
    ? Math.max(0, targetIndex - adjustment)
    : targetIndex + 1 - adjustment
}

/**
 * Resolve dropping on the root list's blank tail area.
 * @returns the root end slot, or `undefined` when the source cannot live at root.
 */
export function resolveRootEndSlot(doc: GroupDocument, source: DragSource): DropSlot | undefined {
  const treeIndex = indexTree(doc)
  const sourceLocation = treeIndex.locations.get(nodeKey(source.ref))
  if (sourceLocation === undefined) return undefined
  if (!canPlaceSource(doc, treeIndex, source, { kind: 'root' })) return undefined
  const rootChildren = doc.orders[ROOT_ORDER_KEY] ?? []
  const sourceAtRoot = sameParent(sourceLocation.parent, { kind: 'root' })
  const index = sourceAtRoot ? Math.max(0, rootChildren.length - 1) : rootChildren.length
  return { parent: { kind: 'root' }, index, depth: 0, requiresConfirm: false }
}

/**
 * Map a final drop slot onto the matching boundary in the pre-drop layout.
 *
 * The layout still renders the dragged source at its old index, while
 * `slot.index` already excludes it. For a same-parent move past the source's
 * old position, the visible insertion gap is therefore one original boundary
 * later than the final index. Other slots map to the same boundary.
 * @param doc - current tree document, still containing the source.
 * @param source - active drag source, or `null` when none is active.
 * @param slot - resolved final drop slot.
 * @returns the parent and boundary index to look up in the layout.
 */
export function markerBoundaryForSlot(
  doc: GroupDocument,
  source: DragSource | null,
  slot: Pick<DropSlot, 'parent' | 'index'>,
): Pick<DropSlot, 'parent' | 'index'> {
  const unchanged = { parent: slot.parent, index: slot.index }
  if (source === null) return unchanged
  const sourceLocation = indexTree(doc).locations.get(nodeKey(source.ref))
  if (sourceLocation === undefined || !sameParent(sourceLocation.parent, slot.parent)) return unchanged
  const sourceIndex = childrenOfParent(doc, sourceLocation.parent)
    .findIndex(ref => sameNodeRef(ref, source.ref))
  if (sourceIndex === -1 || sourceIndex >= slot.index) return unchanged
  return { parent: slot.parent, index: slot.index + 1 }
}
