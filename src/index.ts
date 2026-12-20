/**
 * Host half of dsh-workspace-manager.
 *
 * Registers the plugin's browser routes:
 *   - GROUP_ROUTE: the virtual group document (workspace + session trees);
 *   - SESSION_ROUTE: the destructive session operations (move to another
 *     workspace, delete preview and confirmed delete).
 *   - EXPANSION_ROUTE: per-client disclosure preferences, last whole map wins.
 *
 * Groups are a plugin-private layer persisted as an atomically written JSON
 * document under `$DSH_HOME/storages/dsh-workspace-manager/groups.json`; the
 * official Workspace registry and session artifacts are never touched here.
 * Session move/delete are delegated to the session operations core
 * (`./host/session/session-core.js`, MIT, see notices).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// Loads the `ctx.webServer` augmentation so the route shapes below are typed.
import type {} from '@deepseek-ai/dsh-host-webserver'
import { isBodyTooLarge, readBody, sameOriginWrite } from './host/request.ts'
import {
  readStoredDocument,
  readStoredExpansion,
  resolveDshHome,
  writeStoredDocument,
  writeStoredExpansion,
} from './host/storage.ts'
import {
  applyPendingMoveIntents,
  parseMovePlacement,
  readMoveIntentsFile,
  writeMoveIntentsFile,
  type MoveIntentMap,
  type PendingMoveIntent,
} from './host/move-intents.ts'
import {
  EXPANSION_ROUTE,
  EXPANSION_STORAGE_FILE,
  GROUP_ROUTE,
  GROUP_STORAGE_FILE,
  SESSION_ROUTE,
  normalizeExpansionState,
  normalizeGroupDocument,
  type ExpansionSnapshot,
  type ExpansionState,
  type GroupDocument,
  type GroupsSnapshot,
  type TreeParent,
  type WorkspaceOwnership,
} from './shared/contract.ts'
import { indexTree, nodeKey, workspaceIdOfParent, type TreeIndex } from './shared/ordering.ts'
import { insertNode, placeSession, removeSessions } from './shared/operations.ts'
import { reconcileDocument, type LiveSession, type LiveWorkspace } from './shared/reconcile.ts'
// Plain JavaScript module extracted from dsh-session-manager (MIT); see notices.
import { createSessionCore, type SessionCore } from './host/session/session-core.js'
import { createSessionContext } from './host/session-context.ts'

/**
 * Services the Host half uses. The session move/delete core reads
 * `ctx.sessions`, `ctx.agents` and `ctx.workspaceRegistry` directly, and the
 * session runtime resolves the persistence services; Cordis refuses undeclared direct
 * property access, so they are listed here before activation.
 */
export const inject = [
  'webServer',
  'workspaceRegistry',
  'sessions',
  'agents',
  'sessionPersistence',
]

function errorStatus(error: unknown): number {
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === 'body-too-large') return 413
  if (code === 'delete-preview-required') return 409
  if (code === 'session-not-found' || code === 'workspace-not-found' || code === 'not-found') return 404
  if (code === 'invalid-request' || code === 'bad-request') return 400
  if (code === 'worktree-move-unsupported' || code === 'worktree-state-unavailable' || code === 'working-directory-sync-unsafe') return 409
  return 500
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Opaque HTTP validator for one full canonical snapshot. The document revision
 * covers every tree change; the ownership digest also detects membership-only
 * changes such as an official new-session event before any tree write.
 */
function snapshotEtag(snapshot: GroupsSnapshot): string {
  const digest = createHash('sha256')
  digest.update(`revision:${String(snapshot.doc.revision)}`)
  for (const workspace of snapshot.ownership) {
    digest.update(`\nworkspace:${workspace.workspaceId}:${String(workspace.sessionIds.length)}`)
    for (const sessionId of workspace.sessionIds) digest.update(`\n${sessionId}`)
  }
  return `"dsm-${digest.digest('base64url')}"`
}

/** Opaque validator for one versioned disclosure map. */
function expansionEtag(snapshot: ExpansionSnapshot): string {
  return `"dsm-exp-${String(snapshot.version)}"`
}

/** Whether a parent already exists in the tree index (`root` always does). */
function hasParentLocation(tree: TreeIndex, parent: TreeParent): boolean {
  return parent.kind === 'root'
    || tree.locations.has(nodeKey({ kind: parent.kind, id: parent.id }))
}

/** Minimal shape of one official workspace entity read by the cleanup pass. */
interface WorkspaceEntityLike {
  id?: unknown
  record?: { sessionIds?: unknown }
}

/** Read the durable member list; malformed entities fail closed as a whole. */
function workspaceSessionIds(entity: WorkspaceEntityLike): string[] | undefined {
  const raw = entity.record?.sessionIds
  if (!Array.isArray(raw)) return undefined
  const ids = raw.filter((id): id is string => typeof id === 'string' && id !== '')
  return ids.length === raw.length ? ids : undefined
}

/** Extract identity/origin from one official SessionPersistenceSnapshot. */
function headerFacts(value: unknown): { id: string; origin?: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const header = (value as { header?: { id?: unknown; origin?: unknown } }).header
  if (header === null || typeof header !== 'object') return undefined
  const id = header.id
  if (typeof id !== 'string' || id === '') return undefined
  const origin = typeof header.origin === 'string' && header.origin !== '' ? header.origin : undefined
  return { id, ...(origin === undefined ? {} : { origin }) }
}

/**
 * Read the official workspace/session facts available to the Host.
 *
 * Returns `undefined` when either service is absent or a listing cannot be
 * trusted; cleanup then keeps session data untouched rather than guessing.
 */
async function readLiveFacts(ctx: Context): Promise<{
  workspaces: LiveWorkspace[]
  sessions: Map<string, LiveSession> | undefined
} | undefined> {
  const workspaces = readWorkspaceOwnership(ctx)
  if (workspaces === undefined) return undefined

  const persistence = ctx.get('sessionPersistence') as unknown as {
    list?: () => Promise<unknown[]>
  } | undefined
  const liveSessions = ctx.get('sessions') as unknown as {
    get?: (sessionId: string) => unknown
  } | undefined
  const sessionQuery = ctx.get('sessionQuery') as unknown as {
    getListMetadata?: (session: unknown) => { blank?: unknown } | undefined
  } | undefined
  const readBlank = typeof liveSessions?.get === 'function'
    && typeof sessionQuery?.getListMetadata === 'function'
    ? (sessionId: string): boolean => {
        try {
          const session = liveSessions.get!(sessionId)
          if (session === undefined) return false
          return sessionQuery.getListMetadata!(session)?.blank === true
        } catch {
          return false
        }
      }
    : (): boolean => false
  let sessions: Map<string, LiveSession> | undefined
  if (persistence !== undefined && typeof persistence.list === 'function') {
    try {
      const listed = await persistence.list()
      if (Array.isArray(listed)) {
        const map = new Map<string, LiveSession>()
        let complete = true
        for (const entry of listed) {
          const facts = headerFacts(entry)
          if (facts === undefined) {
            complete = false
            break
          }
          map.set(facts.id, {
            blank: readBlank(facts.id),
            ...(facts.origin === undefined ? {} : { origin: facts.origin }),
          })
        }
        if (complete) sessions = map
      }
    } catch {
      sessions = undefined
    }
  }
  return { workspaces, sessions }
}

/**
 * Read the authoritative workspace membership from the official registry.
 *
 * The durable record is authoritative: the registry's runtime getter filters
 * by its startup/live cwd index and can hide a real member while that index is
 * stale. Returns `undefined` when the registry is unavailable or malformed.
 */
function readWorkspaceOwnership(ctx: Context): WorkspaceOwnership[] | undefined {
  const registry = ctx.get('workspaceRegistry') as unknown as {
    list?: () => unknown[]
  } | undefined
  if (registry === undefined || typeof registry.list !== 'function') return undefined
  let entities: unknown[]
  try {
    entities = registry.list()
  } catch {
    return undefined
  }
  const workspaces: LiveWorkspace[] = []
  for (const entity of entities) {
    if (entity === null || typeof entity !== 'object') return undefined
    const record = entity as WorkspaceEntityLike
    if (typeof record.id !== 'string' || record.id === '') return undefined
    const sessionIds = workspaceSessionIds(record)
    if (sessionIds === undefined) return undefined
    workspaces.push({ workspaceId: record.id, sessionIds })
  }
  return workspaces
}

/** Detached copy of one authoritative ownership snapshot. */
function cloneOwnership(ownership: readonly WorkspaceOwnership[]): WorkspaceOwnership[] {
  return ownership.map(entry => ({ workspaceId: entry.workspaceId, sessionIds: [...entry.sessionIds] }))
}

/** Structural equality for two registry ownership snapshots. */
function sameOwnership(left: readonly WorkspaceOwnership[], right: readonly WorkspaceOwnership[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (a.workspaceId !== b.workspaceId || a.sessionIds.length !== b.sessionIds.length) return false
    for (let member = 0; member < a.sessionIds.length; member += 1) {
      if (a.sessionIds[member] !== b.sessionIds[member]) return false
    }
  }
  return true
}

/** One Host response snapshot combining the document and ownership facts. */
function groupsSnapshot(doc: GroupDocument, ownership: readonly WorkspaceOwnership[]): GroupsSnapshot {
  return { doc, ownership: cloneOwnership(ownership) }
}

/**
 * Register the plugin routes. Returns the disposers so Cordis can unwind them.
 */
export function apply(ctx: Context): (() => void) | undefined {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) {
    ctx.logger.warn('dsh-workspace-manager: webServer service is unavailable; plugin routes are disabled')
    return undefined
  }

  const home = resolveDshHome()
  const dir = join(home, 'storages', 'dsh-workspace-manager')
  const file = join(dir, GROUP_STORAGE_FILE)
  const expansionFile = join(dir, EXPANSION_STORAGE_FILE)

  let cache: GroupDocument | undefined
  let cachedOwnership: WorkspaceOwnership[] = []
  // Host facts are expensive to acquire: sessionPersistence.list() walks every
  // stored session. Official mutations publish events after durability, so a
  // clean cache can serve repeated GETs without polling the whole library.
  // Workspace metadata changes are cheap to re-read from the registry and do
  // not invalidate the session catalog; only session lifecycle/blank changes
  // require another persistence enumeration.
  let sessionFactsEpoch = 0
  let ownershipEpoch = 0
  let cachedFacts: {
    sessionEpoch: number
    ownershipEpoch: number
    workspaces: LiveWorkspace[]
    sessions: Map<string, LiveSession>
  } | undefined
  const invalidateSessionFacts = (): void => {
    sessionFactsEpoch += 1
  }
  const invalidateOwnership = (): void => {
    ownershipEpoch += 1
  }
  /**
   * Refresh synchronous workspace ownership after a Host write. A changed
   * snapshot advances ownershipEpoch so the next GET reconciles the cached
   * document with the reusable session catalog instead of treating the write
   * response as already reconciled. Unchanged ownership keeps the fast path.
   */
  const refreshOwnership = (): WorkspaceOwnership[] | undefined => {
    const ownership = readWorkspaceOwnership(ctx)
    if (ownership === undefined) return undefined
    if (!sameOwnership(cachedOwnership, ownership)) ownershipEpoch += 1
    cachedOwnership = ownership
    return ownership
  }
  let writeTail: Promise<void> = Promise.resolve()
  const intentFile = join(dir, 'move-intents.json')
  let intentsCache: MoveIntentMap | undefined
  let intentTail: Promise<void> = Promise.resolve()
  const activeMoveSessions = new Set<string>()
  let expansionCache: ExpansionSnapshot | undefined
  let expansionTail: Promise<void> = Promise.resolve()

  const loadMoveIntents = async (): Promise<MoveIntentMap> => {
    if (intentsCache !== undefined) return intentsCache
    try {
      intentsCache = await readMoveIntentsFile(intentFile)
    } catch (error) {
      ctx.logger.warn(`dsh-workspace-manager: pending move intents could not be read: ${messageOf(error)}`)
      intentsCache = {}
    }
    return intentsCache
  }

  const updateMoveIntents = (mutate: (current: MoveIntentMap) => MoveIntentMap): Promise<void> => {
    const run = intentTail.then(async () => {
      const current = await loadMoveIntents()
      const next = mutate(current)
      if (next === current) return
      await writeMoveIntentsFile(dir, intentFile, next)
      intentsCache = next
    })
    intentTail = run.then(() => undefined, () => undefined)
    return run
  }

  const recordMoveIntent = (intent: PendingMoveIntent): Promise<void> =>
    updateMoveIntents(current => ({ ...current, [intent.sessionId]: intent }))

  const dropMoveIntents = (sessionIds: readonly string[]): Promise<void> =>
    updateMoveIntents((current) => {
      let changed = false
      const next = { ...current }
      for (const sessionId of sessionIds) {
        if (Object.prototype.hasOwnProperty.call(next, sessionId)) {
          delete next[sessionId]
          changed = true
        }
      }
      return changed ? next : current
    })

  const recoverMoveIntents = async (
    doc: GroupDocument,
    ownership: readonly WorkspaceOwnership[],
    knownSessionIds?: ReadonlySet<string>,
  ): Promise<{ doc: GroupDocument; changed: boolean; consumed: string[] }> => {
    const intents = await loadMoveIntents()
    const pending: MoveIntentMap = {}
    for (const [id, intent] of Object.entries(intents)) {
      if (!activeMoveSessions.has(id)) pending[id] = intent
    }
    if (Object.keys(pending).length === 0) return { doc, changed: false, consumed: [] }
    return applyPendingMoveIntents(doc, pending, ownership, knownSessionIds)
  }

  /**
   * Load and reconcile one document. Callers must already hold `writeTail`
   * because reconciliation may commit the reconciled revision to disk.
   */
  const readDocLocked = async (refresh = false): Promise<GroupDocument> => {
    if (cache !== undefined && !refresh) return cache
    let next = cache ?? await readStoredDocument(file)
    let dirty = false
    let consumedIntents: string[] = []
    const sessionEpochBefore = sessionFactsEpoch
    const ownershipEpochBefore = ownershipEpoch
    let live: Awaited<ReturnType<typeof readLiveFacts>>
    if (cachedFacts !== undefined && cachedFacts.sessionEpoch === sessionEpochBefore) {
      // Session identities/origins/blankness are unchanged. Registry ownership
      // is synchronous and cheap, so refresh only that half of the facts.
      const workspaces = readWorkspaceOwnership(ctx)
      live = workspaces === undefined ? undefined : { workspaces, sessions: cachedFacts.sessions }
      if (workspaces !== undefined) {
        cachedFacts = {
          sessionEpoch: sessionEpochBefore,
          ownershipEpoch: ownershipEpochBefore,
          workspaces,
          sessions: cachedFacts.sessions,
        }
      }
    } else {
      live = await readLiveFacts(ctx)
      if (
        live !== undefined
        && live.sessions !== undefined
        && sessionFactsEpoch === sessionEpochBefore
        && ownershipEpoch === ownershipEpochBefore
      ) {
        cachedFacts = {
          sessionEpoch: sessionEpochBefore,
          ownershipEpoch: ownershipEpochBefore,
          workspaces: live.workspaces,
          sessions: live.sessions,
        }
      } else {
        // A failed/partial scan or an event arriving mid-scan is never cached:
        // the next GET re-reads so it cannot pin pre-event facts indefinitely.
        cachedFacts = undefined
      }
    }
    if (live !== undefined) {
      cachedOwnership = live.workspaces
      const result = reconcileDocument({
        doc: next,
        workspaces: live.workspaces,
        sessions: live.sessions,
        fillMissing: true,
      })
      if (result.changed) {
        next = result.doc
        dirty = true
      }
      const known = live.sessions === undefined ? undefined : new Set(live.sessions.keys())
      const recovered = await recoverMoveIntents(next, live.workspaces, known)
      if (recovered.changed) {
        next = recovered.doc
        dirty = true
      }
      consumedIntents = recovered.consumed
    }
    if (dirty) {
      next = { ...next, revision: next.revision + 1 }
      await writeStoredDocument(dir, file, next)
    }
    cache = next
    if (consumedIntents.length > 0) {
      try {
        await dropMoveIntents(consumedIntents)
      } catch (error) {
        ctx.logger.warn(`dsh-workspace-manager: recovered move intents could not be cleared: ${messageOf(error)}`)
      }
    }
    return next
  }

  /**
   * Read one document, serializing refreshing reconciliation with every write.
   *
   * A GET reconciliation can advance the revision and rewrite the file; running
   * it alongside a POST commit would let either request overwrite the other's
   * cache and bytes. Non-refreshing cache hits stay synchronous.
   */
  const readGroupsSnapshot = async (refresh = true): Promise<GroupsSnapshot> => {
    if (!refresh && cache !== undefined) return groupsSnapshot(cache, cachedOwnership)
    const run = writeTail.then(async () => {
      // Fast path: the cached facts were read after the last invalidation,
      // no move is in flight, and no pending intent needs recovery. The
      // document itself is already reconciled against these same facts.
      if (
        refresh
        && cache !== undefined
        && cachedFacts !== undefined
        && cachedFacts.sessionEpoch === sessionFactsEpoch
        && cachedFacts.ownershipEpoch === ownershipEpoch
        && activeMoveSessions.size === 0
        && intentsCache !== undefined
        && Object.keys(intentsCache).length === 0
      ) {
        return groupsSnapshot(cache, cachedOwnership)
      }
      const doc = await readDocLocked(refresh)
      return groupsSnapshot(doc, cachedOwnership)
    })
    writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Apply one mutation to the document on a single serialized chain. Every
   * accepted write bumps the revision and is committed before the promise
   * resolves; a failed write leaves the previous cached document intact.
   */
  const commitGroupDoc = (mutate: (current: GroupDocument) => GroupDocument): Promise<GroupDocument> => {
    const run = writeTail.then(async () => {
      const current = await readDocLocked()
      const next = normalizeGroupDocument(mutate(current))
      if (next === null) {
        throw Object.assign(new Error('group document rejected by validation'), { code: 'bad-request' })
      }
      next.revision = current.revision + 1
      await writeStoredDocument(dir, file, next)
      cache = next
      return next
    })
    writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Commit one Client document against its expected revision.
   *
   * The expected revision is checked inside the serialized chain, so a write
   * based on an older snapshot is refused with the current snapshot instead of
   * overwriting another writer. The Host reconciles the accepted structure with
   * authoritative workspace ownership before persisting and returns that
   * canonical snapshot; unowned/missing sessions are filled by the Client from
   * its own session catalog on the next reconcile.
   */
  const commitClientDocument = (
    expectedRevision: number,
    incoming: GroupDocument,
  ): Promise<{ conflict: boolean; snapshot: GroupsSnapshot }> => {
    const run = writeTail.then(async () => {
      let current = cache ?? await readStoredDocument(file)
      const ownership = refreshOwnership()
      if (ownership !== undefined) {
        const recovered = await recoverMoveIntents(current, ownership)
        if (recovered.changed) {
          current = { ...recovered.doc, revision: current.revision + 1 }
          await writeStoredDocument(dir, file, current)
          cache = current
        }
        if (recovered.consumed.length > 0) {
          try {
            await dropMoveIntents(recovered.consumed)
          } catch (error) {
            ctx.logger.warn(`dsh-workspace-manager: recovered move intents could not be cleared: ${messageOf(error)}`)
          }
        }
      }
      if (expectedRevision !== current.revision) {
        return { conflict: true, snapshot: groupsSnapshot(current, cachedOwnership) }
      }
      let next: GroupDocument
      if (ownership !== undefined) {
        const result = reconcileDocument({
          doc: incoming,
          workspaces: ownership,
          fillMissing: true,
        })
        if (result.changed) {
          const normalized = normalizeGroupDocument({ ...result.doc, revision: current.revision + 1 })
          if (normalized === null) {
            throw Object.assign(new Error('group document rejected by validation'), { code: 'bad-request' })
          }
          next = normalized
        } else {
          next = { ...incoming, revision: current.revision + 1 }
        }
      } else {
        next = { ...incoming, revision: current.revision + 1 }
      }
      await writeStoredDocument(dir, file, next)
      cache = next
      return { conflict: false, snapshot: groupsSnapshot(next, cachedOwnership) }
    })
    writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Commit the tree half of a session move after the official move succeeded.
   *
   * Removal of old references and insertion at the confirmed target slot share
   * one serialized document write, so no second Client POST can race with the
   * official snapshot. A target that vanished or belongs to another workspace
   * falls back to the target workspace's first slot with a warning.
   */
  const commitMovePlacement = (
    sessionId: string,
    targetWorkspaceId: string,
    target: { parent: TreeParent; index: number } | undefined,
  ): Promise<{ doc: GroupDocument; warning?: string }> => {
    const run = writeTail.then(async () => {
      const current = cache ?? await readStoredDocument(file)
      refreshOwnership()
      let next = removeSessions(current, [sessionId])
      let warning: string | undefined
      if (target !== undefined) {
        let treeIndex = indexTree(next)
        let parent = target.parent
        let index = target.index
        const fallback = (): void => {
          parent = { kind: 'workspace', id: targetWorkspaceId }
          index = 0
          warning = '原定位置不可用，会话已迁移到目标工作区首位'
        }
        if (workspaceIdOfParent(treeIndex, parent) !== targetWorkspaceId) fallback()
        if (parent.kind === 'workspace' && !hasParentLocation(treeIndex, parent)) {
          next = insertNode(next, { kind: 'workspace', id: parent.id }, { kind: 'root' }, 0)
          treeIndex = indexTree(next)
        }
        const placed = placeSession(next, sessionId, parent, index)
        if (placed === next) {
          fallback()
          treeIndex = indexTree(next)
          if (parent.kind === 'workspace' && !hasParentLocation(treeIndex, parent)) {
            next = insertNode(next, { kind: 'workspace', id: parent.id }, { kind: 'root' }, 0)
          }
          const retried = placeSession(next, sessionId, parent, 0)
          if (retried !== next) next = retried
        } else {
          next = placed
        }
      }
      const normalized = normalizeGroupDocument({ ...next, revision: current.revision + 1 })
      if (normalized === null) {
        throw Object.assign(new Error('group document rejected by validation'), { code: 'bad-request' })
      }
      await writeStoredDocument(dir, file, normalized)
      cache = normalized
      return { doc: normalized, ...(warning === undefined ? {} : { warning }) }
    })
    writeTail = run.then(() => undefined, () => undefined)
    return run
  }

  // Session core is created lazily so its optional service lookups happen once
  // the profile has finished composing, not while the plugin is mounting.
  let core: SessionCore | undefined
  const sessionCore = (): SessionCore => {
    if (core === undefined) {
      core = createSessionCore(createSessionContext(ctx), { home })
    }
    return core
  }

  /** Drop group memberships for sessions that were deleted or moved away. */
  const forgetSessions = async (sessionIds: readonly string[]): Promise<GroupDocument> => {
    if (sessionIds.length === 0) return cache ?? await readStoredDocument(file)
    const committed = await commitGroupDoc((current) => {
      const next = removeSessions(current, sessionIds)
      return next === current ? current : next
    })
    if (cachedFacts !== undefined) {
      for (const sessionId of sessionIds) cachedFacts.sessions.delete(sessionId)
    }
    refreshOwnership()
    return committed
  }

  const enqueueExpansion = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = expansionTail.then(operation)
    expansionTail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Load the disclosure file once per Host lifetime while serialized with
   * replacements. A malformed/unreadable file rejects the operation instead of
   * being replaced by an empty map.
   */
  const loadExpansionLocked = async (): Promise<ExpansionSnapshot> => {
    if (expansionCache === undefined) expansionCache = await readStoredExpansion(expansionFile)
    return expansionCache
  }

  const readExpansionSnapshot = (): Promise<ExpansionSnapshot> =>
    enqueueExpansion(async () => {
      const current = await loadExpansionLocked()
      return { version: current.version, expansion: { ...current.expansion } }
    })

  /**
   * Whole-map last-write-wins replacement. Requests serialize on one chain;
   * only a successful atomic write advances the version and cache.
   */
  const replaceExpansion = (expansion: ExpansionState): Promise<ExpansionSnapshot> =>
    enqueueExpansion(async () => {
      const current = await loadExpansionLocked()
      if (current.version >= Number.MAX_SAFE_INTEGER) throw new Error('expansion preference version exhausted')
      const next: ExpansionSnapshot = {
        version: current.version + 1,
        expansion: { ...expansion },
      }
      await writeStoredExpansion(dir, expansionFile, next)
      expansionCache = next
      return { version: next.version, expansion: { ...next.expansion } }
    })

  const reply = (res: ServerResponse, code: number, body: unknown, head: boolean): void => {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    if (head) {
      res.end()
      return
    }
    res.end(JSON.stringify(body))
  }

  const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
    const text = await readBody(req)
    if (text.trim() === '') return {}
    try {
      return JSON.parse(text)
    } catch {
      throw Object.assign(new Error('invalid json body'), { code: 'bad-request' })
    }
  }

  const handleGroups = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET'
    const head = method === 'HEAD'
    if (method === 'GET' || head) {
      const snapshot = await readGroupsSnapshot(true)
      const etag = snapshotEtag(snapshot)
      res.setHeader('etag', etag)
      const ifNoneMatch = req.headers['if-none-match']
      const tags = typeof ifNoneMatch === 'string'
        ? ifNoneMatch.split(',').map(tag => tag.trim())
        : []
      if (tags.includes(etag)) {
        res.statusCode = 304
        res.setHeader('cache-control', 'no-store')
        res.end()
        return
      }
      reply(res, 200, snapshot, head)
      return
    }
    if (method !== 'POST') {
      reply(res, 405, { error: { code: 'method-not-allowed', message: 'method not allowed' } }, false)
      return
    }
    if (!sameOriginWrite(req)) {
      reply(res, 403, { error: { code: 'forbidden', message: 'cross-origin write refused' } }, false)
      return
    }
    const raw = await readJsonBody(req)
    const envelope = raw as { expectedRevision?: unknown; doc?: unknown } | null
    const expectedRevision = envelope?.expectedRevision
    if (
      envelope === null
      || typeof envelope !== 'object'
      || Array.isArray(envelope)
      || typeof expectedRevision !== 'number'
      || !Number.isInteger(expectedRevision)
      || expectedRevision < 0
      || envelope.doc === undefined
    ) {
      reply(res, 400, { error: { code: 'bad-request', message: 'expectedRevision and doc are required' } }, false)
      return
    }
    const doc = normalizeGroupDocument(envelope.doc)
    if (doc === null) {
      reply(res, 400, { error: { code: 'bad-request', message: 'invalid group document' } }, false)
      return
    }
    const outcome = await commitClientDocument(expectedRevision, doc)
    if (outcome.conflict) {
      res.setHeader('etag', snapshotEtag(outcome.snapshot))
      reply(res, 409, {
        error: { code: 'revision-conflict', message: 'group document revision conflict' },
        snapshot: outcome.snapshot,
      }, false)
      return
    }
    res.setHeader('etag', snapshotEtag(outcome.snapshot))
    reply(res, 200, outcome.snapshot, false)
  }

  const handleExpansion = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET'
    const head = method === 'HEAD'
    if (method === 'GET' || head) {
      const snapshot = await readExpansionSnapshot()
      const etag = expansionEtag(snapshot)
      res.setHeader('etag', etag)
      const ifNoneMatch = req.headers['if-none-match']
      const tags = typeof ifNoneMatch === 'string'
        ? ifNoneMatch.split(',').map(tag => tag.trim())
        : []
      if (tags.includes(etag)) {
        res.statusCode = 304
        res.setHeader('cache-control', 'no-store')
        res.end()
        return
      }
      reply(res, 200, snapshot, head)
      return
    }
    if (method !== 'POST') {
      reply(res, 405, { error: { code: 'method-not-allowed', message: 'method not allowed' } }, false)
      return
    }
    if (!sameOriginWrite(req)) {
      reply(res, 403, { error: { code: 'forbidden', message: 'cross-origin write refused' } }, false)
      return
    }
    const raw = await readJsonBody(req)
    const envelope = raw as { expansion?: unknown } | null
    if (
      envelope === null
      || typeof envelope !== 'object'
      || Array.isArray(envelope)
      || envelope.expansion === undefined
    ) {
      reply(res, 400, { error: { code: 'bad-request', message: 'expansion is required' } }, false)
      return
    }
    const expansion = normalizeExpansionState(envelope.expansion)
    if (expansion === null) {
      reply(res, 400, { error: { code: 'bad-request', message: 'invalid expansion preferences' } }, false)
      return
    }
    const snapshot = await replaceExpansion(expansion)
    res.setHeader('etag', expansionEtag(snapshot))
    reply(res, 200, snapshot, false)
  }

  const handleSession = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      reply(res, 405, { error: { code: 'method-not-allowed', message: 'method not allowed' } }, false)
      return
    }
    if (!sameOriginWrite(req)) {
      reply(res, 403, { error: { code: 'forbidden', message: 'cross-origin write refused' } }, false)
      return
    }
    const body = await readJsonBody(req) as Record<string, unknown>
    const action = typeof body.action === 'string' ? body.action : ''
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    if (sessionId === '') {
      reply(res, 400, { error: { code: 'bad-request', message: 'sessionId is required' } }, false)
      return
    }
    try {
      const sessionOps = sessionCore()
      if (action === 'delete-preview') {
        const preview = await sessionOps.withSessionCatalog(async () => {
          const artifact = await sessionOps.readSessionArtifact(sessionId, undefined, { headerOnly: true })
          if (artifact === undefined) {
            throw Object.assign(new Error('session not found'), { code: 'session-not-found' })
          }
          const descendants = await sessionOps.findDescendantSubagents([sessionId])
          const token = sessionOps.issueDeletePreview([sessionId], descendants)
          return {
            token,
            sessionId,
            title: artifact.meta.title ?? '',
            descendantIds: descendants.map(child => child.id),
            descendantCount: descendants.length,
          }
        })
        reply(res, 200, {
          ok: true,
          result: preview,
        }, false)
        return
      }
      if (action === 'delete') {
        const token = typeof body.token === 'string' ? body.token : ''
        if (token === '') {
          throw Object.assign(new Error('删除预览已失效，请重新打开确认'), { code: 'delete-preview-required' })
        }
        const allowed = sessionOps.consumeDeletePreview(token, [sessionId])
        const result = await sessionOps.withSessionCatalog(() =>
          sessionOps.mutate(sessionId, () => sessionOps.deleteSession(sessionId, { allowed })))
        // Clean plugin-owned tree placements after the artifact is gone.
        const removedIds = [sessionId, ...(Array.isArray(result.deletedSubagents) ? result.deletedSubagents as string[] : [])]
        try {
          const doc = await forgetSessions(removedIds)
          reply(res, 200, {
            ok: true,
            result,
            snapshot: groupsSnapshot(doc, cachedOwnership),
          }, false)
        } catch (error) {
          result.warnings = [...(Array.isArray(result.warnings) ? result.warnings as string[] : []), `会话已删除，但未能清理侧栏中的分组与排序：${messageOf(error)}`]
          reply(res, 200, { ok: true, result }, false)
        }
        return
      }
      if (action === 'move') {
        const targetWorkspaceId = typeof body.targetWorkspaceId === 'string' ? body.targetWorkspaceId : ''
        if (targetWorkspaceId === '') {
          throw Object.assign(new Error('targetWorkspaceId is required'), { code: 'bad-request' })
        }
        let target: { parent: TreeParent; index: number } | undefined
        if (body.targetPlacement !== undefined) {
          target = parseMovePlacement(body.targetPlacement)
          if (target === undefined) {
            reply(res, 400, { error: { code: 'bad-request', message: 'invalid targetPlacement' } }, false)
            return
          }
        }
        let recordedIntent = false
        if (target !== undefined) {
          await recordMoveIntent({
            sessionId,
            targetWorkspaceId,
            placement: target,
            createdAt: Date.now(),
          })
          recordedIntent = true
          activeMoveSessions.add(sessionId)
        }
        try {
          let result: Record<string, unknown>
          try {
            result = await sessionOps.mutate(sessionId, () => sessionOps.moveSession(sessionId, targetWorkspaceId))
          } catch (error) {
            if (recordedIntent) {
              try {
                await dropMoveIntents([sessionId])
              } catch (cleanupError) {
                ctx.logger.warn(`dsh-workspace-manager: failed move intent could not be cleared: ${messageOf(cleanupError)}`)
              }
            }
            throw error
          }
          try {
            const committed = await commitMovePlacement(sessionId, targetWorkspaceId, target)
            if (committed.warning !== undefined) {
              result.warnings = [...(Array.isArray(result.warnings) ? result.warnings as string[] : []), committed.warning]
            }
            if (recordedIntent) {
              try {
                await dropMoveIntents([sessionId])
              } catch (cleanupError) {
                ctx.logger.warn(`dsh-workspace-manager: committed move intent could not be cleared: ${messageOf(cleanupError)}`)
              }
            }
            reply(res, 200, {
              ok: true,
              result,
              snapshot: groupsSnapshot(committed.doc, cachedOwnership),
            }, false)
          } catch (error) {
            result.warnings = [...(Array.isArray(result.warnings) ? result.warnings as string[] : []), `会话已迁移，但未能保存侧栏中的位置：${messageOf(error)}`]
            reply(res, 200, { ok: true, result }, false)
          }
        } finally {
          if (recordedIntent) activeMoveSessions.delete(sessionId)
        }
        return
      }
      reply(res, 400, { error: { code: 'bad-request', message: `unknown action "${action}"` } }, false)
    } catch (error) {
      ctx.logger.warn(`dsh-workspace-manager: session action "${action}" failed: ${messageOf(error)}`)
      const code = (error as { code?: unknown } | undefined)?.code
      reply(res, errorStatus(error), {
        ok: false,
        error: {
          code: typeof code === 'string' ? code : 'internal',
          message: messageOf(error),
          ...(error && typeof error === 'object' && 'details' in error ? { details: (error as { details?: unknown }).details } : {}),
        },
      }, false)
    }
  }

  const makeHandler = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      try {
        await handler(req, res)
      } catch (error) {
        if (isBodyTooLarge(error)) {
          res.setHeader('connection', 'close')
          res.once('finish', () => req.destroy())
          reply(res, 413, { error: { code: 'body-too-large', message: 'body too large' } }, false)
          return
        }
        ctx.logger.warn(`dsh-workspace-manager: ${req.method ?? 'GET'} ${req.url ?? ''} failed: ${messageOf(error)}`)
        reply(res, errorStatus(error), { error: { code: 'internal', message: 'internal error' } }, false)
      }
    }

  // All exact routes require an authenticated live DSH Peer; POST writes are
  // additionally fenced to same-origin browser callers inside the handlers.
  const register = (path: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    webServer.register({ kind: 'exact', path, handler: makeHandler(handler), auth: 'required' } as unknown as Parameters<typeof webServer.register>[0])

  // The official workspace domain publishes one durable-change event for
  // membership swaps; live session lifecycles and the first turn (which flips
  // list metadata blank:true -> false) are the only session-side facts that
  // affect tree reconciliation. Non-structural events are ignored so an active
  // conversation does not force a full library rescan on every streamed event.
  const hostEvents = ctx as unknown as {
    on?: (event: string, listener: (...args: unknown[]) => void, options?: { global?: boolean }) => unknown
  }
  const subscribe = (event: string, listener: (...args: unknown[]) => void): (() => void) | undefined => {
    if (typeof hostEvents.on !== 'function') return undefined
    const dispose = hostEvents.on(event, listener, { global: true })
    return typeof dispose === 'function' ? dispose as () => void : undefined
  }
  const factsInvalidators = [
    subscribe('domain/changed', (...args: unknown[]) => {
      const change = args[0] as { domain?: unknown } | undefined
      if (change?.domain === 'workspace') invalidateOwnership()
    }),
    subscribe('session/created', () => invalidateSessionFacts()),
    subscribe('session/disposed', () => invalidateSessionFacts()),
    subscribe('session/event', (...args: unknown[]) => {
      const event = args[1] as { type?: unknown } | undefined
      if (event?.type !== 'turn/start') return
      const session = args[0] as { id?: unknown } | undefined
      const id = typeof session?.id === 'string' ? session.id : undefined
      // A later turn cannot change a session already known to be non-blank;
      // only a blank placeholder becoming real needs a fresh catalog read.
      if (
        id !== undefined
        && cachedFacts !== undefined
        && cachedFacts.sessionEpoch === sessionFactsEpoch
        && cachedFacts.sessions.get(id)?.blank === false
      ) return
      invalidateSessionFacts()
    }),
  ].filter((dispose): dispose is () => void => typeof dispose === 'function')

  const disposers = [
    register(GROUP_ROUTE, handleGroups),
    register(EXPANSION_ROUTE, handleExpansion),
    register(SESSION_ROUTE, handleSession),
  ]
  // Cordis owns the cleanup through `ctx.effect`: toggling the plugin row off
  // or recomposing the profile disposes the fiber and must unregister both
  // exact routes before the next activation registers them again. A returned
  // function from `apply` alone did not unregister them, which made
  // disable -> enable fail with a duplicate exact route warning.
  ctx.effect(() => () => {
    for (const dispose of disposers) {
      if (typeof dispose === 'function') dispose()
    }
    for (const dispose of factsInvalidators) {
      if (typeof dispose === 'function') dispose()
    }
  }, 'dsh-workspace-manager: routes')
  return undefined
}
