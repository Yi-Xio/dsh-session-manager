/**
 * Client half of dsh-workspace-organize.
 *
 * Shadows the shipped `sidebar.workspaces` browser: the entry is registered at
 * `priority: -100`, and a single slot renders the lowest-priority live entry, so
 * the shipped entry stays registered — its declared child slots survive — while
 * this component wins the render. The tree is group > workspace > session.
 *
 * A shadowing entry receives only the owner share and the framework's standard
 * hooks; the official entry's injected action face is NOT forwarded. Every
 * business operation therefore resolves an official client service through
 * `ctx` at call time and arrives as this entry's own injected face.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Component, type ErrorInfo, type ReactNode } from 'react'
// Load the slot-map, the shared-menu service and the standard-hook augmentations
// the browser composes from.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Load the Session status augmentation used by the pinned DSH release.
import type {} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import {
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLayersOutlineRegular,
  IconProjectAddOutlineRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { GroupedBrowser } from './Browser.tsx'
import { EN_DICT, LOCALE_NS, ZH_DICT } from './i18n.ts'
import type { DeletePreview, OrganizeBrowserInjected, OrganizeBrowserProps, Services, SessionMenuTarget, SessionOperationResult } from './contract.ts'
import { sessionMenuExtras } from './menu-bridge.ts'
import { normalizeGroupsSnapshot, SESSION_ROUTE, type GroupsSnapshot } from '../shared/contract.ts'

/** Required services: the render ledger and the locale registry. */
export const inject = ['slots', 'locale']

/**
 * Loud-failure guard. A render crash in this entry makes the slot abdicate and
 * fall back to the shipped browser — and abdication unmounts the crashing
 * boundary together with its `data-slot-error` anchor, so the failure leaves no
 * trace in the DOM. Log the real error first, then re-throw so the slot's own
 * boundary still performs that fallback.
 */
class CrashReporter extends Component<{ children: ReactNode }, { error: Error | undefined }> {
  override state: { error: Error | undefined } = { error: undefined }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('workspace-organize: grouped browser crashed', error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.error !== undefined) throw this.state.error
    return this.props.children
  }
}

/**
 * Report one operation that has no service to drive it.
 *
 * A warning rather than a throw: the tree still renders, and the operator sees
 * which action did nothing instead of losing the whole sidebar.
 * @param operation - the operation that could not run.
 */
function unavailable(operation: string): void {
  console.warn(`workspace-organize: uiWorkspace is unavailable; ${operation} is a no-op`)
}

/** POST one session operation and return its result plus an optional canonical tree snapshot. */
async function postSession<T>(body: Record<string, unknown>): Promise<{ result: T; snapshot?: GroupsSnapshot }> {
  const response = await fetch(SESSION_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  let data: { ok?: boolean; result?: T; snapshot?: unknown; error?: { code?: string; message?: string } } | undefined
  try { data = await response.json() } catch { data = undefined }
  if (!response.ok || data?.ok !== true) {
    const error = new Error(data?.error?.message ?? `HTTP ${String(response.status)}`) as Error & { code?: string }
    if (data?.error?.code !== undefined) error.code = data.error.code
    throw error
  }
  const snapshot = normalizeGroupsSnapshot(data.snapshot)
  return {
    result: data.result as T,
    ...(snapshot === null ? {} : { snapshot }),
  }
}

/**
 * Resolve the official operations once, lazily at call time.
 *
 * Every member reads its service from `ctx` when it runs, so an operation whose
 * service is absent degrades that one action instead of failing the mount, and
 * a service that activates later is picked up without re-registering.
 * @param ctx - client root context.
 * @returns the operation face the browser injects for itself.
 */
function createServices(ctx: Context): Services {
  const workspaces = () => {
    const service = ctx.get('workspaces')
    if (service === undefined) {
      throw new Error('workspace-organize: the workspaces service is unavailable')
    }
    return service
  }
  /** The shell's shared context-menu service, absent only outside the web shell. */
  const menus = () => ctx.get('contextMenus')
  return {
    openSession: (sessionId: SessionId) => {
      const ui = ctx.get('uiWorkspace')
      if (ui === undefined) { unavailable('openSession'); return }
      ui.openSession(sessionId)
    },
    startSession: (workspaceId: WorkspaceId) => {
      const ui = ctx.get('uiWorkspace')
      if (ui === undefined) { unavailable('startSession'); return }
      // No draft options: inheriting the current Workspace, then the recent one,
      // is the shipped New Session behavior, and it neither clears nor prepares
      // a draft until the operator types.
      ui.startSession(workspaceId)
    },
    renameWorkspace: (workspaceId: WorkspaceId, title: string) =>
      workspaces().rename(workspaceId, title).then(() => undefined),
    renameSession: async (sessionId: SessionId, title: string) => {
      // The shipped rename route: the session controller lends a reference whose
      // binding owns the rename, so the Host applies it through the same
      // operation source the official dialog uses.
      const sessions = ctx.get('sessions')
      if (sessions === undefined) {
        throw new Error('workspace-organize: the sessions service is unavailable')
      }
      const result = await sessions.using(
        sessionId,
        { source: 'workspaceOperation' },
        reference => reference.binding.session.rename(title),
      )
      if (!result.ok) throw new Error(result.error.message)
    },
    deleteWorkspace: (workspaceId: WorkspaceId) => workspaces().delete(workspaceId),
    createWorkspace: (input: { path: string }) => workspaces().create(input),
    directoryFlowAvailable: () => ctx.slots.snapshot('factory:directory.browser').length > 0,
    closeSessionMenu: () => { menus()?.close() },
    sessionMenuOn: () => {
      // `active` answers null rather than undefined when nothing is open.
      const target = menus()?.active.getSnapshot()
      return target?.kind === 'session' ? target.value.sessionId : null
    },
    subscribeSessionMenu: (listener) => {
      const service = menus()
      // A shell without the service never changes the answer, so there is
      // nothing to subscribe to and no later change to miss.
      return service === undefined ? () => undefined : service.active.subscribe(listener)
    },
    deletePreview: (sessionId: SessionId) =>
      postSession<DeletePreview>({ action: 'delete-preview', sessionId }).then(outcome => outcome.result),
    deleteSession: async (sessionId: SessionId, token: string) => {
      const outcome = await postSession<SessionOperationResult>({ action: 'delete', sessionId, token })
      return {
        ...outcome.result,
        ...(outcome.snapshot === undefined ? {} : { snapshot: outcome.snapshot }),
      }
    },
    moveSession: async (sessionId: SessionId, targetWorkspaceId: WorkspaceId, target) => {
      const outcome = await postSession<SessionOperationResult>({
        action: 'move',
        sessionId,
        targetWorkspaceId,
        ...(target === undefined ? {} : { targetPlacement: target }),
      })
      return outcome
    },
    resolveSessionMenu: (target) => {
      const service = menus()
      if (service === undefined) return undefined
      try {
        return service.resolve({ kind: 'session', value: target })
      } catch (error) {
        console.warn('dsh-workspace-manager: resolving the session menu failed', error)
        return undefined
      }
    },
    openInAppLabel: (appId) => {
      const key = `app.${appId}`
      const label = ctx.locale.bind('open-in-app')(key)
      return label === key ? appId : label
    },
  }
}

/**
 * Register the grouped browser into the sidebar's workspace hole.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.slots.inject('contextMenu.icon', function* () {
    for (const [key, Icon] of Object.entries({
      'session.group': IconLayersOutlineRegular,
      'session.group.move': IconLayersOutlineRegular,
      'session.group.new': IconProjectAddOutlineRegular,
      'session.group.remove': IconFolderCloseRegular,
      'session.workspace.move': IconFolderOpenRegular,
      'session.workspace.target': IconFolderOpenRegular,
      'session.delete': IconTrashOutlineRegular,
    })) yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
  })
  // Registering through `ctx.effect` ties the dictionaries to this plugin's
  // fiber, so unloading the plugin removes them with the browser entry.
  ctx.effect(
    () => ctx.locale.register(LOCALE_NS, { en: EN_DICT, zh: ZH_DICT }),
    'workspace-organize: dictionaries',
  )
  // Contribute the plugin's session verbs (move to session group / create a
  // session group / move to workspace / delete session) to the shell's shared
  // session context menu. The live action list comes from the mounted browser
  // through the menu bridge; before mount the contribution resolves empty.
  ctx.inject(['contextMenus'], (child) => {
    child.effect(() => child.contextMenus.register({
      id: 'dsh-workspace-manager-session-extras',
      target: 'session',
      order: 700,
      resolve: (target: unknown) => sessionMenuExtras(target as SessionMenuTarget),
    }), 'dsh-workspace-manager: session menu extras')
  })
  const services = createServices(ctx)
  // `slots.inject` waits for the sidebar to declare the hole: the declaration
  // belongs to ui-sidebar's apply, whose activation order is not guaranteed.
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register(
    {
      name: 'sidebar.workspaces',
      // Shadow the shipped entry (default priority 0) and leave room between
      // the two for another plugin to slot in.
      priority: -100,
      // Puts the framework `t` seat on the component props; the copy follows
      // the language selected in DSH and switches without a reload.
      locale: LOCALE_NS,
      inject: (): OrganizeBrowserInjected => ({ services }),
    },
    function OrganizeBrowserEntry(props: OrganizeBrowserProps) {
      return (
        <CrashReporter>
          <GroupedBrowser {...props} />
        </CrashReporter>
      )
    },
  ))
}
