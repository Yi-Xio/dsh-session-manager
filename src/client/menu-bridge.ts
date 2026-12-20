/**
 * Bridge between the registered browser component and the shared session
 * context-menu contribution registered in `apply`.
 *
 * `ctx.contextMenus.register()` takes a resolver registered once at plugin
 * activation, while the actions it returns need the browser's live group
 * document and dialog state. The mounted browser installs its resolver here;
 * the contribution delegates to it and returns no actions while unmounted.
 */
import type { MenuAction, SessionMenuTarget } from './contract.ts'

/** Live resolver supplied by the mounted browser. */
export interface SessionMenuBridge {
  extras(target: SessionMenuTarget): MenuAction[]
}

let bridge: SessionMenuBridge | undefined

/** Install or clear the live browser resolver. */
export function setSessionMenuBridge(next: SessionMenuBridge | undefined): void {
  bridge = next
}

/** Resolve the extra session menu actions for one captured target. */
export function sessionMenuExtras(target: SessionMenuTarget): MenuAction[] {
  try {
    return bridge?.extras(target) ?? []
  } catch (error) {
    console.warn('dsh-workspace-manager: session menu bridge failed', error)
    return []
  }
}
