/**
 * Client-side contract of the dsh-workspace-manager browser.
 *
 * The registered component shadows `sidebar.workspaces`, so it receives the
 * owner share, the framework's standard hooks, and the injected face below.
 */
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ContextMenuTargetMap, MenuResolution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GroupsSnapshot, TreeParent } from '../shared/contract.ts'
import { LOCALE_NS } from './i18n.ts'

/** Recover a branded Workspace id from a plain string in the group document. */
export function asWorkspaceId(value: string): WorkspaceId {
  return value as WorkspaceId
}

/** One Session as the shell's shared context menu addresses it. */
export type SessionMenuTarget = ContextMenuTargetMap['session']

/** Result of a delete preview request. */
export interface DeletePreview {
  token: string
  sessionId: string
  title: string
  descendantIds: string[]
  descendantCount: number
}

/** Result returned by the Host session operation route. */
export interface SessionOperationResult {
  ok?: boolean
  /** Canonical tree snapshot returned with a committed delete/move. */
  snapshot?: GroupsSnapshot
  [key: string]: unknown
}

/** Confirmed target slot carried by one session workspace move. */
export interface MoveSessionPlacement {
  parent: TreeParent
  index: number
}

/** Host result of a move: the official operation plus its canonical tree snapshot. */
export interface SessionMoveOutcome {
  result: SessionOperationResult
  snapshot?: GroupsSnapshot
}

/**
 * The official operations plus the plugin's own session operations.
 * Every member resolves its service at call time so an absent optional
 * service degrades one action instead of failing the mount.
 */
export interface Services {
  /** Select a Session and show its Conversation. */
  openSession: (sessionId: SessionId) => void
  /** Reuse-or-create the Workspace's provisional blank Session and open it. */
  startSession: (workspaceId: WorkspaceId) => void
  /** Rename a Workspace on the Host. */
  renameWorkspace: (workspaceId: WorkspaceId, title: string) => Promise<void>
  /** Rename a Session through its own controller binding. */
  renameSession: (sessionId: SessionId, title: string) => Promise<void>
  /** Delete a Workspace registration; directory and logs stay. */
  deleteWorkspace: (workspaceId: WorkspaceId) => Promise<void>
  /** Adopt a picked host directory as a Workspace. */
  createWorkspace: (input: { path: string }) => Promise<WorkspaceView>
  /** Whether the composed directory browser Factory is currently registered. */
  directoryFlowAvailable: () => boolean
  /** Dismiss the shared context menu, whenever it is open. */
  closeSessionMenu: () => void
  /** The Session the shared context menu currently addresses, if any. */
  sessionMenuOn: () => SessionId | null
  /** Subscribe to changes of {@link Services.sessionMenuOn}. */
  subscribeSessionMenu: (listener: () => void) => () => void
  /** Ask the Host for a delete preview of one session and its subagent descendants. */
  deletePreview: (sessionId: SessionId) => Promise<DeletePreview>
  /** Delete a session after its preview was confirmed. */
  deleteSession: (sessionId: SessionId, token: string) => Promise<SessionOperationResult>
  /** Move a session and commit its confirmed tree placement in one Host operation. */
  moveSession: (
    sessionId: SessionId,
    targetWorkspaceId: WorkspaceId,
    target?: MoveSessionPlacement,
  ) => Promise<SessionMoveOutcome>
  /**
   * Resolve the complete shared session menu (official + plugin contributions)
   * for a custom recursive renderer. The caller selects an action id through
   * the returned resolution and disposes it when the popup closes.
   */
  resolveSessionMenu: (target: SessionMenuTarget) => MenuResolution | undefined
  /** Localized label of one open-in-app application id. */
  openInAppLabel: (appId: string) => string
}

/** The business face this entry injects into its own registration. */
export interface OrganizeBrowserInjected {
  services: Services
}

/** Props of the registered browser: runtime shares, the locale seat, plus its injected face. */
export type OrganizeBrowserProps =
  & PropsRuntime<'sidebar.workspaces'>
  & PropsRenderFactories
  & OrganizeBrowserInjected
  & PropsLocale<typeof LOCALE_NS>

/** One action returned by a shared context-menu contribution. */
export interface MenuAction {
  id: string
  label: string
  icon?: { key: string; src?: string }
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  children?: MenuAction[]
  run?: () => void
}
