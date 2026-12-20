/**
 * Stable membership projection of the official session catalog.
 *
 * Tree visibility, reconciliation and ownership facts depend only on which
 * session ids exist and whether a row is blank or a hidden child origin; they
 * do not depend on titles, timestamps or running status. Keeping one identity
 * for that membership lets title/status-only snapshot updates skip full layout
 * and reconciliation work.
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Row facts that affect tree membership/eligibility. */
export interface SessionMembershipRow {
  readonly blank: boolean
  readonly origin?: string
}

/** Stable session membership catalog. */
export interface SessionMembershipCatalog {
  readonly ids: readonly SessionId[]
  readonly byId: Readonly<Record<string, SessionMembershipRow | undefined>>
}

/**
 * Return the previous membership catalog when list-row facts are unchanged;
 * otherwise build a detached snapshot with only membership fields.
 * @param previous - previously returned catalog.
 * @param list - latest official session list snapshot.
 * @returns stable catalog identity for unchanged membership.
 */
export function selectSessionMembership(
  previous: SessionMembershipCatalog | undefined,
  list: SessionListState,
): SessionMembershipCatalog {
  const rows = list.byId as Readonly<Record<string, { blank?: boolean; origin?: string } | undefined>>
  if (previous !== undefined && previous.ids.length === list.ids.length) {
    const keys = Object.keys(rows)
    let same = keys.length === Object.keys(previous.byId).length
    if (same) {
      for (let index = 0; index < list.ids.length; index += 1) {
        if (previous.ids[index] !== list.ids[index]) {
          same = false
          break
        }
      }
    }
    if (same) {
      for (const key of keys) {
        const row = rows[key]
        const prior = previous.byId[key]
        if ((row === undefined) !== (prior === undefined)) {
          same = false
          break
        }
        if (row !== undefined && prior !== undefined) {
          if (prior.blank !== (row.blank === true) || prior.origin !== row.origin) {
            same = false
            break
          }
        }
      }
    }
    if (same) return previous
  }
  const byId: Record<string, SessionMembershipRow> = {}
  for (const [key, row] of Object.entries(rows)) {
    if (row === undefined) continue
    byId[key] = {
      blank: row.blank === true,
      ...(row.origin === undefined ? {} : { origin: row.origin }),
    }
  }
  return { ids: [...list.ids], byId }
}
