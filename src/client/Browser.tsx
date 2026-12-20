/**
 * The unified session/workspace tree browser rendered in place of the shipped
 * `sidebar.workspaces` region.
 *
 * Every node is a generic group, an official workspace, or a session leaf.
 * Group roles derive from their position: a group without a workspace ancestor
 * organizes workspaces/groups, while a group inside a workspace organizes that
 * workspace's sessions/groups. Every parent owns one unified child order; only
 * a session workspace-change asks for confirmation.
 */
import {
  IconCloseFillRegular,
  IconEllipsisOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLoadingOutlineRegular,
  IconNewChatOutlineRegular,
  IconProjectAddOutlineRegular,
  IconRightUpOutlineRegular,
  IconSearchOutlineRegular,
  IconSlidersTwoOutlineRegular,
  StateDot,
  Tooltip,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import Package from 'lucide-react/icons/package'
import PackageOpen from 'lucide-react/icons/package-open'
import MessageSquare from 'lucide-react/icons/message-square'
import type { MenuResolution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  emptyGroupDocument,
  type GroupRecord,
  type TreeNodeRef,
  type TreeParent,
} from '../shared/contract.ts'
import {
  childrenOfParent,
  groupPathOf,
  indexTree,
  nodeKey,
} from '../shared/ordering.ts'
import {
  moveNode,
} from '../shared/operations.ts'
import { reconcileDocument } from '../shared/reconcile.ts'
import type { MenuAction, OrganizeBrowserProps, SessionMenuTarget } from './contract.ts'
import { DialogHost, dialogKey, type Dialog } from './dialogs.tsx'
import { submitBrowserDialog } from './dialog-submit.ts'
import { actionErrorMessage, withDetail } from './feedback.ts'
import { pruneExpansion } from './groups.ts'
import { messagesFrom } from './i18n.ts'
import { buildLiveSessions, buildLiveWorkspaces } from './live-facts.ts'
import { selectSessionMembership, type SessionMembershipCatalog } from './session-membership.ts'
import { buildSessionMenuExtras } from './session-menu-extras.ts'
import { buildSessionMenuModel } from './session-menu-model.ts'
import {
  buildGroupMenuSpec,
  buildViewMenuSpec,
  buildWorkspaceMenuSpec,
  type MenuSpec,
} from './menu-specs.tsx'
import { setSessionMenuBridge } from './menu-bridge.ts'
import { loadOpenInApps, openInApp } from './open-in-app.ts'
import { NestedMenu, type NestedMenuEntry } from './NestedMenu.tsx'
import { menuEntryToNested } from './menu-view.tsx'
import {
  mainSessionId,
  rowStatus,
  runningSubagentCount,
  sessionMatchesQuery,
  sessionShown,
  timeLabel,
} from './select.ts'
import { STYLES } from './styles.ts'
import {
  layoutSearchResults,
  layoutTree,
  markerTopForSlot,
  type FlatTreeRow,
} from './tree-layout.ts'
import { VirtualTreeList } from './VirtualTreeList.tsx'
import { useHostTree } from './use-host-tree.ts'
import { useHostExpansion } from './use-host-expansion.ts'
import { useTreeDrag } from './use-tree-drag.ts'
import { useAddWorkspace } from './use-add-workspace.ts'

interface OpenMenu {
  rowKey: string
  at: { x: number; y: number }
  items: MenuEntry[]
  actions: Readonly<Record<string, () => void>>
  selectedId?: string | undefined
  returnFocus?: HTMLElement | undefined
  toggleTarget?: HTMLElement | undefined
}

interface SessionMenuState {
  targetId: SessionId
  at: { x: number; y: number }
  returnFocus: HTMLElement | null
  toggleTarget?: HTMLElement | undefined
  resolution: MenuResolution
  items: NestedMenuEntry[]
}

function indent(depth: number): CSSProperties {
  return { '--dsh-workspace-indent': `${depth * 16}px` } as CSSProperties
}

/** Insertion line overlaid at the resolved result position and depth. */
function DropMarker({ top, depth, crossWorkspace = false }: {
  top: number
  depth: number
  crossWorkspace?: boolean
}) {
  return (
    <div
      className={`dwo-drop-marker${crossWorkspace ? ' dwo-drop-marker-cross' : ''}`}
      style={{ ...indent(depth), top }}
      data-drop-depth={depth}
      data-drop-cross-workspace={crossWorkspace ? 'true' : undefined}
      aria-hidden="true"
    >
      {crossWorkspace && (
        <span className="dwo-drop-cross">
          <IconRightUpOutlineRegular size={12} />
        </span>
      )}
    </div>
  )
}

export function GroupedBrowser(props: OrganizeBrowserProps) {
  const { wide, expandSidebar, services, t, useSectionScroller, renderFactorySlot } = props
  const { useWorkspaces, useSessions, useSessionStatus } = props
  const { bindScrollerRef } = useSectionScroller()
  const messages = useMemo(() => messagesFrom(t), [t])
  const workspaceSnapshot = useWorkspaces(snapshot => snapshot)
  const list = useSessions(snapshot => snapshot)
  const statuses = useSessionStatus(snapshot => snapshot)
  const panelActive = props.usePanelInfo(info => info.activePanelId !== null)
  const shellSessionMenuOn = useSyncExternalStore(services.subscribeSessionMenu, services.sessionMenuOn)

  const workspaces = workspaceSnapshot.items
  const workspaceLabel = (workspace: { title: string }): string =>
    workspaceDisplayTitle(workspace.title, messages.defaultWorkspace)
  const workspaceReady = workspaceSnapshot.phase === 'ready' && workspaceSnapshot.state !== 'loading'
  const sessionReady = list.phase === 'ready'
  const membershipRef = useRef<SessionMembershipCatalog | undefined>(undefined)
  const sessionMembership = useMemo(
    () => (membershipRef.current = selectSessionMembership(membershipRef.current, list)),
    [list],
  )

  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [menu, setMenu] = useState<OpenMenu | undefined>(undefined)
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | undefined>(undefined)
  const [dialog, setDialog] = useState<Dialog | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [pendingWorkspaces, setPendingWorkspaces] = useState<ReadonlySet<string>>(new Set())
  const [openInApps, setOpenInApps] = useState<readonly string[] | undefined>(undefined)
  // Optimistic ownership overlays bridge the gap between a successful Host
  // session move/delete and the official snapshot catching up, so local
  // reconciliation cannot snap the tree back to the stale owner.
  const [pendingMoves, setPendingMoves] = useState<ReadonlyMap<string, string>>(new Map())
  const [pendingDeletes, setPendingDeletes] = useState<ReadonlySet<string>>(new Set())
  const searchInput = useRef<HTMLInputElement | null>(null)
  const sessionResolutionRef = useRef<MenuResolution | undefined>(undefined)
  const sessionLocalActionsRef = useRef<Map<string, () => void>>(new Map())
  const menuRequestRef = useRef(0)
  const bridgeRef = useRef<{ extras: (target: SessionMenuTarget) => MenuAction[] }>({ extras: () => [] })
  const openInAppsRef = useRef<readonly string[] | undefined>(undefined)
  const openInAppsLoadingRef = useRef<Promise<readonly string[]> | undefined>(undefined)
  const mountedRef = useRef(true)
  const remoteSyncBlockedRef = useRef(false)
  const seenLiveExpansionKeysRef = useRef<Set<string>>(new Set())
  const [now, setNow] = useState(() => Date.now())

  const {
    doc,
    hostOwnership,
    factsKnownSessionIds,
    factsSnapshotOwners,
    loadError,
    hostSaved,
    saveFailed,
    saveError,
    clearLoadError,
    latestDocument,
    persist,
    adoptHostSnapshot,
    setLocalDocument,
    retrySave,
  } = useHostTree(sessionMembership, workspaces, {
    saveConflictMessage: messages.saveConflict,
    onNotice: setNotice,
    canAcceptRemote: () => !remoteSyncBlockedRef.current,
  })
  const { expansion, updateExpansion } = useHostExpansion({
    canAcceptRemote: () => !remoteSyncBlockedRef.current,
  })

  // The application list is only needed by a workspace menu's "Open" submenu.
  // Load it on first use instead of making every sidebar mount query the Host.
  const ensureOpenInApps = useCallback((): void => {
    if (openInAppsRef.current !== undefined || openInAppsLoadingRef.current !== undefined) return
    openInAppsLoadingRef.current = loadOpenInApps().then((apps) => {
      openInAppsRef.current = apps
      if (mountedRef.current) setOpenInApps(apps)
      return apps
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (searchOpen) searchInput.current?.focus({ preventScroll: true })
  }, [searchOpen])

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])

  const normalizedQuery = query.trim().toLowerCase()
  const currentDoc = doc ?? emptyGroupDocument()
  const searching = normalizedQuery !== ''

  const dismissNotice = (): void => {
    setNotice(undefined)
    clearLoadError()
  }

  // Live snapshots for reconciliation. Host ownership is authoritative for
  // sessions known when facts were fetched; only sessions that appeared later
  // (and blank placeholders) fall back to the official WorkspaceView.
  const liveWorkspaces = useMemo(() => buildLiveWorkspaces({
    list: sessionMembership,
    workspaces,
    hostOwnership,
    factsKnownSessionIds,
    factsSnapshotOwners,
    pendingMoves,
    pendingDeletes,
    pendingWorkspaces,
  }), [
    workspaces,
    hostOwnership,
    factsKnownSessionIds,
    factsSnapshotOwners,
    sessionMembership,
    pendingMoves,
    pendingDeletes,
    pendingWorkspaces,
  ])

  const liveSessions = useMemo(
    () => buildLiveSessions(sessionMembership, pendingDeletes),
    [sessionMembership, pendingDeletes],
  )

  // Drop optimistic ownership overlays once official snapshots reflect them.
  useEffect(() => {
    setPendingMoves((current) => {
      if (current.size === 0) return current
      const next = new Map(current)
      let changed = false
      const hostOwner = new Map<string, string>()
      for (const entry of hostOwnership) {
        for (const raw of entry.sessionIds) {
          const id = String(raw)
          if (!hostOwner.has(id)) hostOwner.set(id, entry.workspaceId)
        }
      }
      for (const [sessionId, target] of current) {
        const snapshotOwner = workspaces.find(workspace =>
          workspace.sessionIds.some(id => String(id) === sessionId))?.workspaceId
        if ((snapshotOwner !== undefined && String(snapshotOwner) === target)
          || hostOwner.get(sessionId) === target) {
          next.delete(sessionId)
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [workspaces, hostOwnership])

  useEffect(() => {
    setPendingDeletes((current) => {
      if (current.size === 0) return current
      const present = new Set(list.ids.map(String))
      let changed = false
      const next = new Set<string>()
      for (const id of current) {
        if (present.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : current
    })
  }, [list])

  // Drop pending-workspace overlays once the official workspace list includes them.
  useEffect(() => {
    if (pendingWorkspaces.size === 0) return
    const present = new Set(workspaces.map(workspace => String(workspace.workspaceId)))
    setPendingWorkspaces((current) => {
      if (current.size === 0) return current
      let changed = false
      const next = new Set<string>()
      for (const id of current) {
        if (present.has(id)) changed = true
        else next.add(id)
      }
      return changed ? next : current
    })
  }, [workspaces, pendingWorkspaces])

  // Reconcile the persisted tree with live workspaces and sessions: prune stale
  // placements, add missing nodes at default positions, and mirror every change
  // to the Host. While a session delete/move dialog is busy, the official
  // snapshot may catch up before the Host session route returns its canonical
  // tree snapshot; defer reconciliation instead of writing intermediate trees.
  useEffect(() => {
    if (!workspaceReady || !sessionReady || busy || doc === undefined) return
    const base = latestDocument() ?? doc
    const result = reconcileDocument({
      doc: base,
      workspaces: liveWorkspaces,
      sessions: liveSessions,
      fillMissing: true,
    })
    if (result.changed) void persist(result.doc)
  }, [workspaceReady, sessionReady, busy, doc, liveWorkspaces, liveSessions, persist])

  // Prune preferences only after this client has actually observed their
  // group/workspace alive. A preference can arrive from another device one
  // poll before the tree document names its newly created node; pruning every
  // unknown key would treat that new preference as stale and publish its loss.
  // Wait for a confirmed tree snapshot: an optimistic delete that later fails
  // or conflicts must not remove the still-live node's preference on the Host.
  useEffect(() => {
    if (!workspaceReady || !sessionReady || doc === undefined || !hostSaved || saveFailed) return
    const live = new Set<string>()
    for (const group of doc.groups) live.add(`g:${group.id}`)
    for (const workspace of workspaces) live.add(`ws:${String(workspace.workspaceId)}`)
    const seen = seenLiveExpansionKeysRef.current
    const retained = new Set(live)
    for (const key of Object.keys(expansion)) {
      if (!seen.has(key)) retained.add(key)
    }
    const next = pruneExpansion(expansion, retained)
    for (const key of live) seen.add(key)
    if (next !== expansion) updateExpansion(next)
  }, [workspaceReady, sessionReady, doc, workspaces, expansion, updateExpansion, hostSaved, saveFailed])

  const main = useMemo(() => mainSessionId(list), [list])
  const mainBlank = main !== undefined && sessionMembership.byId[String(main)]?.blank === true
  const currentSessionId = panelActive ? undefined : main

  const treeIndex = useMemo(() => indexTree(currentDoc), [currentDoc])
  const groupById = useMemo(
    () => new Map(currentDoc.groups.map(group => [group.id, group])),
    [currentDoc],
  )
  const workspaceById = useMemo(
    () => new Map(workspaces.map(workspace => [String(workspace.workspaceId), workspace])),
    [workspaces],
  )
  const ownerOfSession = useMemo(() => {
    const map = new Map<string, string>()
    for (const workspace of liveWorkspaces) {
      const workspaceId = workspace.workspaceId
      for (const sessionId of workspace.sessionIds) {
        if (!map.has(sessionId)) map.set(sessionId, workspaceId)
      }
    }
    return map
  }, [liveWorkspaces])

  const activeWorkspaceId = useMemo(() => {
    if (currentSessionId === undefined) return undefined
    return ownerOfSession.get(String(currentSessionId))
  }, [currentSessionId, ownerOfSession])

  const blankOwnerId = mainBlank && main !== undefined && sessionMembership.byId[String(main)]?.origin !== 'subagent'
    ? ownerOfSession.get(String(main))
    : undefined

  const setExpanded = (key: string, value: boolean): void => {
    updateExpansion({ ...expansion, [key]: value })
  }

  const isExpanded = (key: string, fallback: boolean): boolean => {
    if (searching) return true
    const explicit = expansion[key]
    return explicit === undefined ? fallback : explicit
  }

  const sessionVisibleAt = useCallback((sessionId: string, contextWorkspaceId: string | undefined): boolean => {
    const id = sessionId as SessionId
    const row = sessionMembership.byId[sessionId]
    if (!sessionShown(row, id, main)) return false
    if (row === undefined || row.blank) return false
    return ownerOfSession.get(sessionId) === contextWorkspaceId
  }, [sessionMembership, main, ownerOfSession])

  const flatResults = useMemo(() => {
    if (normalizedQuery === '') return []
    const results: Array<{ id: SessionId; workspaceId?: string }> = []
    const walk = (parent: TreeParent, contextWorkspaceId: string | undefined): void => {
      for (const ref of childrenOfParent(currentDoc, parent)) {
        if (ref.kind === 'session') {
          const id = ref.id as SessionId
          if (!sessionVisibleAt(ref.id, contextWorkspaceId)) continue
          if (!sessionMatchesQuery(list.byId[id], normalizedQuery, messages.untitled)) continue
          results.push({
            id,
            ...(contextWorkspaceId === undefined ? {} : { workspaceId: contextWorkspaceId }),
          })
        } else if (ref.kind === 'group') {
          if (groupById.has(ref.id)) walk({ kind: 'group', id: ref.id }, contextWorkspaceId)
        } else if (workspaceById.has(ref.id)) {
          walk({ kind: 'workspace', id: ref.id }, ref.id)
        }
      }
    }
    walk({ kind: 'root' }, undefined)
    return results
  }, [normalizedQuery, currentDoc, groupById, workspaceById, sessionVisibleAt, list, messages.untitled])

  const workspaceIds = useMemo(
    () => new Set(workspaces.map(workspace => String(workspace.workspaceId))),
    [workspaces],
  )
  const treeLayout = useMemo(() => layoutTree({
    doc: currentDoc,
    workspaceIds,
    expansion,
    activeWorkspaceId,
    ...(blankOwnerId !== undefined && main !== undefined ? { blankSessionId: String(main) } : {}),
    ...(blankOwnerId === undefined ? {} : { blankOwnerId }),
    isSessionVisible: sessionVisibleAt,
  }), [currentDoc, workspaceIds, expansion, activeWorkspaceId, mainBlank, main, blankOwnerId, sessionVisibleAt])
  const searchLayout = useMemo(() => layoutSearchResults(flatResults), [flatResults])

  /* ---------------------- menus ---------------------- */

  const closeSessionMenu = useCallback((): void => {
    menuRequestRef.current += 1
    sessionResolutionRef.current?.dispose()
    sessionResolutionRef.current = undefined
    sessionLocalActionsRef.current.clear()
    setSessionMenu(undefined)
  }, [])

  const openMenu = (
    rowKey: string,
    spec: MenuSpec,
    at: { x: number; y: number },
    returnFocus?: HTMLElement,
    toggleTarget?: HTMLElement,
  ): void => {
    // Only one menu may be open at a time.
    if (rowKey.startsWith('ws:')) ensureOpenInApps()
    services.closeSessionMenu()
    closeSessionMenu()
    setMenu({
      rowKey,
      at,
      items: spec.items,
      actions: spec.actions,
      selectedId: spec.selectedId,
      returnFocus,
      ...(toggleTarget === undefined ? {} : { toggleTarget }),
    })
  }

  const menuProps = (rowKey: string, spec: () => MenuSpec) => ({
    onContextMenu: (event: React.MouseEvent): void => {
      event.preventDefault()
      const row = event.currentTarget as HTMLElement
      row.focus({ preventScroll: true })
      openMenu(rowKey, spec(), { x: event.clientX, y: event.clientY }, row)
    },
  })

  const openMenuUnder = (rowKey: string, spec: MenuSpec, button: HTMLElement): void => {
    const rect = button.getBoundingClientRect()
    openMenu(rowKey, spec, { x: rect.left, y: rect.bottom + 4 }, button, button)
  }

  /** Toggle a button-anchored menu: the same trigger closes it instead of reopening it. */
  const toggleMenuUnder = (rowKey: string, spec: MenuSpec, button: HTMLElement): void => {
    if (menu?.rowKey === rowKey && menu.toggleTarget === button) {
      setMenu(undefined)
      return
    }
    openMenuUnder(rowKey, spec, button)
  }

  const openSessionMenuFor = (
    target: SessionMenuTarget,
    at: { x: number; y: number },
    returnFocus?: HTMLElement | null,
    toggleTarget?: HTMLElement,
  ): void => {
    services.closeSessionMenu()
    setMenu(undefined)
    closeSessionMenu()
    const resolution = services.resolveSessionMenu(target)
    if (resolution === undefined) return
    const requestId = ++menuRequestRef.current
    sessionResolutionRef.current = resolution
    void resolution.ready.then(() => {
      if (requestId !== menuRequestRef.current) return
      const model = buildSessionMenuModel(resolution.source.getSnapshot(), bridgeRef.current.extras(target))
      sessionLocalActionsRef.current = model.localActions
      setSessionMenu({
        targetId: target.sessionId,
        at,
        returnFocus: returnFocus ?? null,
        ...(toggleTarget === undefined ? {} : { toggleTarget }),
        resolution,
        items: model.items,
      })
    }).catch((error: unknown) => {
      console.warn('dsh-workspace-manager: session menu resolution failed', error)
      if (requestId === menuRequestRef.current) closeSessionMenu()
    })
  }

  useEffect(() => {
    if (shellSessionMenuOn !== null) {
      setMenu(undefined)
      closeSessionMenu()
    }
  }, [shellSessionMenuOn, closeSessionMenu])

  useEffect(() => () => {
    sessionResolutionRef.current?.dispose()
    sessionResolutionRef.current = undefined
  }, [])

  /* ---------------------- persistence operations ---------------------- */

  const openCreateGroup = (input: {
    parent: TreeParent
    role: 'workspace' | 'session'
    moveWorkspaceId?: string
    moveSessionId?: SessionId
    moveGroupId?: string
  }): void => {
    setDialog({ kind: 'createGroup', ...input })
  }

  const requestDeleteSession = (sessionId: SessionId): void => {
    setNotice(undefined)
    void services.deletePreview(sessionId).then((preview) => {
      setDialog({
        kind: 'deleteSession',
        sessionId,
        title: preview.title || list.byId[sessionId]?.title || messages.untitled,
        token: preview.token,
        descendantCount: preview.descendantCount,
      })
    }).catch((error: unknown) => {
      const message = actionErrorMessage(error, messages)
      console.warn('dsh-workspace-manager: delete preview failed', sessionId, error)
      setNotice(withDetail(messages.sessionPreviewFailed, message, messages))
    })
  }

  const moveWorkspaceToParent = (workspaceId: string, parent: TreeParent): void => {
    const next = moveNode(currentDoc, { kind: 'workspace', id: workspaceId }, parent, 0)
    if (next !== currentDoc) void persist(next)
  }

  const moveGroupToParent = (groupId: string, parent: TreeParent): void => {
    const next = moveNode(currentDoc, { kind: 'group', id: groupId }, parent, 0)
    if (next !== currentDoc) void persist(next)
  }

  const moveSessionToGroup = (sessionId: SessionId, groupId: string): void => {
    const next = moveNode(
      currentDoc,
      { kind: 'session', id: String(sessionId) },
      { kind: 'group', id: groupId },
      0,
    )
    if (next !== currentDoc) void persist(next)
  }

  const removeSessionFromGroup = (sessionId: SessionId, workspaceId: string): void => {
    const next = moveNode(
      currentDoc,
      { kind: 'session', id: String(sessionId) },
      { kind: 'workspace', id: workspaceId },
      0,
    )
    if (next !== currentDoc) void persist(next)
  }

  const openMoveSessionDialog = (
    sessionId: SessionId,
    title: string,
    targetWorkspaceId: string,
    targetWorkspaceTitle: string,
    parent: TreeParent,
    index: number,
  ): void => {
    const sourceOwner = ownerOfSession.get(String(sessionId))
    const sourceWorkspace = sourceOwner === undefined ? undefined : workspaceById.get(sourceOwner)
    const sourceWorkspaceTitle = sourceOwner === undefined
      ? messages.unassigned
      : (sourceWorkspace === undefined ? sourceOwner : workspaceLabel(sourceWorkspace))
    const targetGroupPath = parent.kind === 'group' && groupById.has(parent.id)
      ? groupPathOf(currentDoc, parent.id, treeIndex)
      : undefined
    setDialog({
      kind: 'moveSessionWorkspace',
      sessionId,
      title,
      sourceWorkspaceTitle,
      targetWorkspaceId,
      targetWorkspaceTitle,
      targetParent: parent,
      targetIndex: index,
      ...(targetGroupPath === undefined ? {} : { targetGroupPath }),
      targetPosition: Math.max(1, index + 1),
    })
  }

  const openMoveSessionToWorkspace = (sessionId: SessionId, target: { workspaceId: WorkspaceId; title: string }): void => {
    const row = list.byId[sessionId]
    const title = row?.title || messages.untitled
    const targetId = String(target.workspaceId)
    openMoveSessionDialog(
      sessionId,
      title,
      targetId,
      workspaceLabel(target),
      { kind: 'workspace', id: targetId },
      0,
    )
  }

  /* ---------------------- shared session menu bridge ---------------------- */

  bridgeRef.current = {
    extras: buildSessionMenuExtras({
      messages,
      currentDoc,
      groupById,
      workspaces,
      hasWorkspace: workspaceId => workspaceById.has(workspaceId),
      workspaceTitle: workspaceLabel,
      ownerOfSession,
      treeIndex,
      openCreateGroup,
      moveSessionToGroup,
      removeSessionFromGroup,
      openMoveSessionToWorkspace,
      requestDeleteSession,
    }),
  }

  useEffect(() => {
    setSessionMenuBridge({ extras: target => bridgeRef.current.extras(target) })
    return () => { setSessionMenuBridge(undefined) }
  }, [])

  /* ---------------------- menu specifications ---------------------- */

  const workspaceMenuSpec = (workspace: (typeof workspaces)[number], label: string): MenuSpec =>
    buildWorkspaceMenuSpec({
      messages,
      workspace,
      label,
      currentDoc,
      groupById,
      treeIndex,
      openInApps: openInApps ?? [],
      openInAppLabel: services.openInAppLabel,
      startSession: services.startSession,
      openInApp,
      setNotice,
      openCreateGroup,
      moveWorkspaceToParent,
      setDialog,
    })

  // If a workspace menu opened before the lazily requested application list
  // arrived, fill in its "Open" section without closing or replacing the menu.
  useEffect(() => {
    if (openInApps === undefined || menu === undefined || !menu.rowKey.startsWith('ws:')) return
    const workspace = workspaceById.get(menu.rowKey.slice(3))
    if (workspace === undefined) return
    const spec = workspaceMenuSpec(workspace, workspaceLabel(workspace))
    const hadOpen = menu.items.some(item => item.id === 'open')
    const hasOpen = spec.items.some(item => item.id === 'open')
    if (hadOpen === hasOpen && !hasOpen) return
    setMenu(current => current !== undefined && current.rowKey === menu.rowKey
      ? { ...current, items: spec.items, actions: spec.actions }
      : current)
  }, [openInApps])

  const groupMenuSpec = (group: GroupRecord, role: 'workspace' | 'session'): MenuSpec =>
    buildGroupMenuSpec({
      messages,
      group,
      role,
      currentDoc,
      groupById,
      treeIndex,
      openAddWorkspace,
      openCreateGroup,
      moveGroupToParent,
      setDialog,
    })

  const setAllExpanded = (value: boolean): void => {
    const next: Record<string, boolean> = {}
    for (const group of currentDoc.groups) next[`g:${group.id}`] = value
    for (const workspace of workspaces) next[`ws:${String(workspace.workspaceId)}`] = value
    updateExpansion(next)
  }

  const viewMenu: MenuSpec = buildViewMenuSpec({
    messages,
    canCreateGroup: doc !== undefined,
    openCreateGroup,
    setAllExpanded,
  })

  /* ---------------------- drag handling ---------------------- */

  const {
    treeDrag,
    dropSlot,
    clearDropSlot,
    endDrag,
    beginDrag,
    handleRowDragOver,
    handleRowDrop,
    handleRootOver,
    handleRootDrop,
  } = useTreeDrag({
    searching,
    currentDoc,
    latestDocument,
    persist,
    sessionTitle: sessionId => list.byId[sessionId]?.title,
    untitled: messages.untitled,
    workspaceTitle: (workspaceId) => {
      const workspace = workspaceById.get(workspaceId)
      return workspace === undefined ? workspaceId : workspaceLabel(workspace)
    },
    openMoveSessionDialog,
  })

  /* ---------------------- rendering helpers ---------------------- */

  const renderSession = (
    sessionId: SessionId,
    depth: number,
    workspaceId: string | undefined,
    searchMode = false,
  ): ReactNode => {
    const row = list.byId[sessionId]
    if (row === undefined) return null
    if (row.origin === 'subagent') return null
    const isBlank = row.blank
    if (isBlank && sessionId !== main) return null
    const title = isBlank ? messages.blankSession : row.title || messages.untitled
    const status = rowStatus(
      statuses,
      sessionId,
      messages,
      row.running,
      runningSubagentCount(list, sessionId, statuses),
    )
    const isSelected = currentSessionId === sessionId
    const menuOpen = sessionMenu?.targetId === sessionId
    const target: SessionMenuTarget = { sessionId, displayTitle: row.title ?? '' }
    const open = (): void => { services.openSession(sessionId) }
    const draggable = !isBlank && !searching && !searchMode
    const isDragging = treeDrag?.ref.kind === 'session' && treeDrag.ref.id === String(sessionId)
    const isUnowned = workspaceId === undefined && ownerOfSession.get(String(sessionId)) === undefined
    const rowKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
      if (event.target !== event.currentTarget) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      open()
    }
    const canTarget = !isBlank && !searching && !searchMode
    const sessionRef: TreeNodeRef = { kind: 'session', id: String(sessionId) }
    return (
      <div
        key={`session:${sessionId}`}
        className={`dwo-row dwo-session-row${menuOpen ? ' menu-open' : ''}`}
        role="treeitem"
        data-row-key={`session:${sessionId}`}
        data-dragging={isDragging ? 'true' : undefined}
        aria-level={depth + 1}
        aria-selected={isSelected}
        style={indent(depth)}
        tabIndex={0}
        draggable={draggable}
        onDragStart={draggable
          ? (event) => {
              event.stopPropagation()
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('application/x-dsh-session', String(sessionId))
              event.dataTransfer.setData('text/plain', String(sessionId))
              beginDrag({
                ref: sessionRef,
                sessionOwner: ownerOfSession.get(String(sessionId)),
              })
            }
          : undefined}
        onDragEnd={draggable ? endDrag : undefined}
        onDragOver={canTarget ? event => handleRowDragOver(event, sessionRef, false) : undefined}
        onDrop={canTarget ? event => handleRowDrop(event, sessionRef, false) : undefined}
        onClick={open}
        onDoubleClick={isBlank ? undefined : () => setDialog({ kind: 'renameSession', sessionId, current: row.title ?? '' })}
        onKeyDown={rowKeyDown}
        onContextMenu={isBlank
          ? (event) => { event.preventDefault() }
          : (event) => {
              event.preventDefault()
              const rowElement = event.currentTarget as HTMLElement
              rowElement.focus({ preventScroll: true })
              openSessionMenuFor(target, { x: event.clientX, y: event.clientY }, rowElement)
            }}
      >
        <span className="dwo-slot">
          {!isBlank && status.state !== 'idle'
            ? <StateDot state={status.state} />
            : <MessageSquare className="dwo-session-icon" size={14} strokeWidth={1.5} aria-hidden="true" />}
        </span>
        <span className="dwo-row-title">{title}</span>
        {isUnowned && !isBlank && (
          <span className="dwo-unowned-tag" data-unowned-tag="">{messages.unassigned}</span>
        )}
        {!isBlank && (
          <span className={status.trailing === undefined ? 'dwo-time' : 'dwo-time dwo-time-status'}>
            {status.trailing ?? timeLabel(row.updatedAt, now, messages)}
          </span>
        )}
        {!isBlank && (
          <span className="dwo-actions" onClick={(event) => { event.stopPropagation() }}>
            <Tooltip label={messages.sessionMenu} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className="dwo-act-btn"
                aria-label={messages.sessionMenu}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-context-menu-trigger=""
                onClick={(event) => {
                  if (menuOpen) {
                    closeSessionMenu()
                    return
                  }
                  const rect = event.currentTarget.getBoundingClientRect()
                  openSessionMenuFor(
                    target,
                    { x: rect.left, y: rect.bottom + 4 },
                    event.currentTarget,
                    event.currentTarget,
                  )
                }}
              >
                <IconEllipsisOutlineRegular size={16} />
              </button>
            </Tooltip>
          </span>
        )}
      </div>
    )
  }

  const renderFlatRow = (row: FlatTreeRow): ReactNode => {
    if (row.ref.kind === 'group') {
      const group = groupById.get(row.ref.id)
      return group === undefined ? null : renderGroup(group, row.depth)
    }
    if (row.ref.kind === 'workspace') {
      const workspace = workspaceById.get(row.ref.id)
      return workspace === undefined ? null : renderWorkspace(workspace, row.depth)
    }
    return renderSession(row.ref.id as SessionId, row.depth, row.workspaceId)
  }

  const renderGroup = (group: GroupRecord, depth: number): ReactNode => {
    const key = `g:${group.id}`
    const isOpen = isExpanded(key, true)
    const role = treeIndex.groupRoles.get(group.id) ?? 'workspace'
    const isDragging = treeDrag?.ref.kind === 'group' && treeDrag.ref.id === group.id
    const groupRef: TreeNodeRef = { kind: 'group', id: group.id }
    const spec = () => groupMenuSpec(group, role)
    return (
      <div
          className={`dwo-row dwo-group-row${menu?.rowKey === key ? ' menu-open' : ''}`}
          role="treeitem"
          data-row-key={`group:${group.id}`}
          data-dragging={isDragging ? 'true' : undefined}
          aria-level={depth + 1}
          aria-expanded={isOpen}
          style={indent(depth)}
          tabIndex={0}
          draggable={!searching}
          onDragStart={searching
            ? undefined
            : (event) => {
                event.stopPropagation()
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', group.id)
                beginDrag({ ref: groupRef })
              }}
          onDragEnd={searching ? undefined : endDrag}
          onDragOver={searching ? undefined : event => handleRowDragOver(event, groupRef, isOpen)}
          onDrop={searching ? undefined : event => handleRowDrop(event, groupRef, isOpen)}
          onClick={() => setExpanded(key, !isOpen)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            setExpanded(key, !isOpen)
          }}
          {...menuProps(key, spec)}
        >
          <span className="dwo-slot" data-node-icon="group">
            {isOpen
              ? <PackageOpen size={16} strokeWidth={1.5} aria-hidden="true" />
              : <Package size={16} strokeWidth={1.5} aria-hidden="true" />}
          </span>
          <span className="dwo-text">
            <span className="dwo-row-title dwo-group-title">{group.name}</span>
          </span>
          <span className="dwo-actions">
            <Tooltip label={messages.groupMenu} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className="dwo-act-btn"
                aria-label={messages.groupMenu}
                aria-haspopup="menu"
                aria-expanded={menu?.rowKey === key}
                onClick={(event) => {
                  event.stopPropagation()
                  toggleMenuUnder(key, spec(), event.currentTarget)
                }}
              >
                <IconEllipsisOutlineRegular size={16} />
              </button>
            </Tooltip>
          </span>
        </div>
    )
  }

  const renderWorkspace = (workspace: (typeof workspaces)[number], depth: number): ReactNode => {
    const workspaceId = String(workspace.workspaceId)
    const key = `ws:${workspaceId}`
    const label = workspaceLabel(workspace)
    const isOpen = isExpanded(key, workspaceId === activeWorkspaceId)
    const workspaceRef: TreeNodeRef = { kind: 'workspace', id: workspaceId }
    const isDragging = treeDrag?.ref.kind === 'workspace' && treeDrag.ref.id === workspaceId
    const spec = () => workspaceMenuSpec(workspace, label)
    return (
      <div
          className={`dwo-row dwo-ws-row${menu?.rowKey === key ? ' menu-open' : ''}`}
          role="treeitem"
          data-row-key={`workspace:${workspaceId}`}
          data-dragging={isDragging ? 'true' : undefined}
          aria-level={depth + 1}
          aria-expanded={isOpen}
          style={indent(depth)}
          tabIndex={0}
          draggable={!searching}
          onDragStart={searching
            ? undefined
            : (event) => {
                event.stopPropagation()
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', workspaceId)
                beginDrag({ ref: workspaceRef })
              }}
          onDragEnd={searching ? undefined : endDrag}
          onDragOver={searching ? undefined : event => handleRowDragOver(event, workspaceRef, isOpen)}
          onDrop={searching ? undefined : event => handleRowDrop(event, workspaceRef, isOpen)}
          onClick={() => setExpanded(key, !isOpen)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            setExpanded(key, !isOpen)
          }}
          {...menuProps(key, spec)}
        >
          <span
            className={`dwo-slot dwo-folder dwo-ws-icon${activeWorkspaceId === workspaceId ? ' active' : ''}`}
            data-node-icon="workspace"
          >
            {isOpen ? <IconFolderOpenRegular size={16} /> : <IconFolderCloseRegular size={16} />}
          </span>
          <span className="dwo-text">
            <span className="dwo-row-title">{label}</span>
          </span>
          <span className="dwo-actions">
            <Tooltip label={messages.workspaceMenu} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className="dwo-act-btn"
                aria-label={messages.workspaceMenu}
                aria-haspopup="menu"
                aria-expanded={menu?.rowKey === key}
                onClick={(event) => {
                  event.stopPropagation()
                  toggleMenuUnder(key, spec(), event.currentTarget)
                }}
              >
                <IconEllipsisOutlineRegular size={16} />
              </button>
            </Tooltip>
            <Tooltip label={messages.newSession} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className="dwo-act-btn"
                aria-label={messages.newSession}
                onClick={(event) => {
                  event.stopPropagation()
                  services.startSession(workspace.workspaceId)
                }}
              >
                <IconNewChatOutlineRegular size={14} />
              </button>
            </Tooltip>
          </span>
        </div>
    )
  }

  /* ---------------------- dialog submission ---------------------- */

  const submitDialog = (current: Dialog, name: string): Promise<void> =>
    submitBrowserDialog(current, name, {
      messages,
      services,
      currentDoc,
      latestDocument,
      persist,
      adoptHostSnapshot,
      setLocalDocument,
      setDialog,
      setBusy,
      setNotice,
      addPendingDeletes: (ids) => {
        setPendingDeletes((previous) => {
          const next = new Set(previous)
          for (const id of ids) next.add(id)
          return next
        })
      },
      addPendingMove: (sessionId, workspaceId) => {
        setPendingMoves((previous) => {
          const next = new Map(previous)
          next.set(sessionId, workspaceId)
          return next
        })
      },
    })

  const {
    addWorkspaceOpen,
    addWorkspaceBusy,
    openAddWorkspace,
    closeAddWorkspaceFlow,
    adoptWorkspaceDirectory,
  } = useAddWorkspace({
    messages,
    directoryFlowAvailable: services.directoryFlowAvailable,
    createWorkspace: services.createWorkspace,
    startSession: services.startSession,
    currentDoc,
    latestDocument,
    persist,
    setPendingWorkspaces,
    setExpanded,
    setNotice,
  })

  // Remote snapshots wait while a local interaction or operation owns the
  // visible tree; the next conditional probe applies them once idle.
  remoteSyncBlockedRef.current = busy
    || dialog !== undefined
    || menu !== undefined
    || sessionMenu !== undefined
    || sessionResolutionRef.current !== undefined
    || treeDrag !== null
    || dropSlot !== undefined
    || addWorkspaceOpen
    || addWorkspaceBusy
    || pendingMoves.size > 0
    || pendingDeletes.size > 0
    || pendingWorkspaces.size > 0

  const pendingLoad = doc === undefined || !workspaceReady
  const displayNotice = notice ?? (loadError === undefined ? undefined : withDetail(messages.loadFailed, loadError, messages))

  if (!wide) {
    return (
      <div className="dwo-browse rail">
        <style>{STYLES}</style>
        <div className="dwo-header">
          <Tooltip label={messages.addWorkspace} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              className="dwo-icon-btn"
              aria-label={messages.addWorkspace}
              onClick={() => {
                expandSidebar()
                openAddWorkspace()
              }}
            >
              <IconProjectAddOutlineRegular size={18} />
            </button>
          </Tooltip>
        </div>
        <div className="dwo-rail-search">
          <Tooltip label={messages.search} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              className="dwo-icon-btn dwo-search-btn"
              aria-label={messages.search}
              onClick={() => {
                expandSidebar()
                setSearchOpen(true)
              }}
            >
              <IconSearchOutlineRegular size={18} />
            </button>
          </Tooltip>
        </div>
      </div>
    )
  }

  const activeRows = searching ? searchLayout.rows : treeLayout.rows
  const dropMarkerTop = !searching && dropSlot !== undefined
    ? markerTopForSlot(treeLayout, dropSlot)
    : undefined
  const dropMarker = dropMarkerTop === undefined || dropSlot === undefined
    ? undefined
    : (
        <DropMarker
          top={dropMarkerTop}
          depth={dropSlot.depth}
          crossWorkspace={dropSlot.requiresConfirm}
        />
      )
  const pinnedKeys = treeDrag === null ? undefined : [nodeKey(treeDrag.ref)]
  const renderVisibleRow = (row: FlatTreeRow): ReactNode => searching
    ? renderSession(row.ref.id as SessionId, row.depth, row.workspaceId, true)
    : renderFlatRow(row)

  return (
    <div className="dwo-browse">
      <style>{STYLES}</style>
      <div className="dwo-header">
        <span className={`dwo-head-label${searchOpen ? ' hidden' : ''}`}>{messages.organizeTitle}</span>
        <div className={`dwo-search-slot${searchOpen ? ' open' : ''}`}>
          <div
            className={`dwo-search${searchOpen ? ' open' : ''}`}
            onClick={() => {
              setSearchOpen(true)
              searchInput.current?.focus({ preventScroll: true })
            }}
          >
            <Tooltip label={messages.search} side="bottom" align="end" delayMs={500} portal>
              <button
                type="button"
                className="dwo-icon-btn dwo-search-btn"
                aria-label={messages.search}
                aria-expanded={searchOpen}
                onClick={(event) => {
                  event.stopPropagation()
                  setSearchOpen(true)
                  searchInput.current?.focus({ preventScroll: true })
                }}
              >
                <IconSearchOutlineRegular size={searchOpen ? 11 : 14} />
              </button>
            </Tooltip>
            <input
              ref={searchInput}
              className="dwo-search-input"
              tabIndex={searchOpen ? 0 : -1}
              placeholder={messages.search}
              value={query}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setSearchOpen(false)
                  setQuery('')
                }
              }}
            />
            {searchOpen && (
              <Tooltip label={messages.closeSearch} side="bottom" align="end" delayMs={500} portal>
                <button
                  type="button"
                  className="dwo-search-clear"
                  aria-label={messages.closeSearch}
                  onClick={(event) => {
                    event.stopPropagation()
                    setSearchOpen(false)
                    setQuery('')
                  }}
                >
                  <IconCloseFillRegular size={12} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
        <div className={`dwo-head-actions${searchOpen ? ' hidden' : ''}`}>
          <Tooltip label={messages.viewOptions} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              className="dwo-icon-btn"
              aria-label={messages.viewOptions}
              aria-haspopup="menu"
              aria-expanded={menu?.rowKey === 'view'}
              onClick={(event) => {
                event.stopPropagation()
                toggleMenuUnder('view', viewMenu, event.currentTarget)
              }}
            >
              <IconSlidersTwoOutlineRegular size={16} />
            </button>
          </Tooltip>
          <Tooltip label={messages.addWorkspace} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              className="dwo-icon-btn"
              aria-label={messages.addWorkspace}
              onClick={() => { openAddWorkspace() }}
            >
              <IconProjectAddOutlineRegular size={16} />
            </button>
          </Tooltip>
          {!hostSaved && !saveFailed && (
            <span className="dwo-saving" title={messages.savePending} aria-label={messages.savePending}>
              <IconLoadingOutlineRegular size={14} />
            </span>
          )}
          {saveFailed && (
            <Tooltip
              label={saveError === undefined
                ? `${messages.saveFailed}${messages.saveFailedHint}`
                : `${withDetail(messages.saveFailed, saveError, messages)}${messages.saveFailedHint}`}
              side="bottom"
              align="end"
              delayMs={500}
              portal
            >
              <button
                type="button"
                className="dwo-icon-btn dwo-save-failed"
                aria-label={messages.retrySave}
                onClick={retrySave}
              >
                !
              </button>
            </Tooltip>
          )}
        </div>
      </div>
      {displayNotice !== undefined && (
        <div className="dwo-notice" role="alert">
          <span>{displayNotice}</span>
          <button type="button" className="dwo-notice-link" onClick={dismissNotice}>{messages.close}</button>
        </div>
      )}
      {pendingLoad ? (
        <div className="dwo-empty">{messages.loading}</div>
      ) : (
        <div className="dwo-tree-body">
          <VirtualTreeList
            rows={activeRows}
            ariaLabel={messages.organizeTitle}
            scrollerRef={bindScrollerRef}
            marker={dropMarker}
            markerTop={dropMarkerTop}
            pinnedKeys={pinnedKeys}
            autoScroll={treeDrag !== null}
            renderRow={renderVisibleRow}
            onDragOver={handleRootOver}
            onDrop={handleRootDrop}
            onDragLeave={(event) => {
              const next = event.relatedTarget as Node | null | undefined
              if (next != null && event.currentTarget.contains(next)) return
              clearDropSlot()
            }}
          />
          <span className="dwo-fade" aria-hidden="true" />
        </div>
      )}
      {menu !== undefined && (
        <NestedMenu
          at={menu.at}
          returnFocus={menu.returnFocus ?? null}
          {...(menu.toggleTarget === undefined ? {} : { toggleTarget: menu.toggleTarget })}
          items={menu.items.map(menuEntryToNested)}
          onSelect={(id) => {
            setMenu(undefined)
            menu.actions[id]?.()
          }}
          onClose={() => setMenu(undefined)}
        />
      )}
      {sessionMenu !== undefined && (
        <NestedMenu
          at={sessionMenu.at}
          returnFocus={sessionMenu.returnFocus}
          {...(sessionMenu.toggleTarget === undefined ? {} : { toggleTarget: sessionMenu.toggleTarget })}
          items={sessionMenu.items}
          onSelect={(id) => {
            const local = sessionLocalActionsRef.current.get(id)
            if (local !== undefined) local()
            else sessionMenu.resolution.select(id)
            closeSessionMenu()
          }}
          onClose={closeSessionMenu}
        />
      )}
      {dialog !== undefined && (
        <DialogHost
          key={dialogKey(dialog)}
          dialog={dialog}
          busy={busy}
          messages={messages}
          close={() => setDialog(undefined)}
          submit={name => submitDialog(dialog, name)}
        />
      )}
      {renderFactorySlot('directory.browser', {
        open: addWorkspaceOpen,
        busy: addWorkspaceBusy,
        onPicked: adoptWorkspaceDirectory,
        onCancel: closeAddWorkspaceFlow,
        onError: (message) => {
          closeAddWorkspaceFlow()
          setNotice(`${messages.addWorkspaceFailed}: ${message}`)
        },
      }, { fallback: null })}
    </div>
  )
}
