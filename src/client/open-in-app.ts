/**
 * Thin browser client for the Host's open-in-app routes.
 *
 * The route shapes and payloads belong to DSH's open-in-app host/client pair;
 * the sidebar uses the same application catalog, icon endpoint and launch
 * endpoint so workspace directories open in the same applications users
 * already pick for sessions.
 */

/** GET: installed directory applications in Host order. */
const APPS_ROUTE = '/open-in-app/apps'
/** POST: launch one application on a directory. */
const OPEN_ROUTE = '/open-in-app/open'
/** GET: PNG icon for one application id. */
const ICON_ROUTE = '/open-in-app/icon'

/** Provider id of the shell's session open-in-app menu contribution. */
const OPEN_IN_APP_SESSION_PROVIDER = 'open-in-app.openWith'

/**
 * Read the Host's installed directory applications.
 * Failures (including a Host without the open-in-app plugin) read as no apps.
 */
export async function loadOpenInApps(): Promise<readonly string[]> {
  try {
    const response = await fetch(APPS_ROUTE, { headers: { accept: 'application/json' } })
    if (!response.ok) return []
    const payload: unknown = await response.json()
    if (payload === null || typeof payload !== 'object') return []
    const apps = (payload as { apps?: unknown }).apps
    if (!Array.isArray(apps)) return []
    return apps.filter((id): id is string => typeof id === 'string')
  } catch {
    return []
  }
}

/**
 * Launch one installed application on a workspace directory.
 * @returns whether the Host accepted the handoff.
 */
export async function openInApp(appId: string, path: string): Promise<boolean> {
  try {
    const response = await fetch(OPEN_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app: appId, path }),
    })
    return response.ok
  } catch {
    return false
  }
}

/** Icon URL for one application id. */
export function openInAppIconUrl(appId: string): string {
  return `${ICON_ROUTE}/${encodeURIComponent(appId)}`
}

/** Whether a resolved shared session-menu view is the open-in-app contribution. */
export function isOpenInAppSessionView(id: string): boolean {
  return id.startsWith(`${encodeURIComponent(OPEN_IN_APP_SESSION_PROVIDER)}/`)
}
