/**
 * Catalog-scoped persistence reads for delete preview/confirmation.
 *
 * One preview or delete operation must reuse a single `persistence.list()`
 * enumeration across artifact lookups and descendant scans, while the next
 * operation starts from a fresh catalog.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionCore } from '../src/host/session/session-core.js'
import { encodeFsSessionSegment, encodeProjectSegment } from '../src/host/session/session-files.js'

let home: string | undefined

afterEach(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

async function createCatalogHarness() {
  home = await mkdtemp(join(tmpdir(), 'dsm-catalog-'))
  const workspaceDir = join(home, 'workspace')
  const sessionsRoot = join(home, 'sessions')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(sessionsRoot, { recursive: true })
  const sessionId = 'catalog-session'
  const header = {
    version: 4,
    id: sessionId,
    createdAt: 1_700_000_000_000,
    cwd: workspaceDir,
    title: 'Catalog session',
    isSeeded: false,
  }
  const artifactPath = join(
    sessionsRoot,
    encodeProjectSegment(workspaceDir),
    encodeFsSessionSegment(sessionId),
    'session.jsonl',
  )
  await mkdir(dirname(artifactPath), { recursive: true })
  await writeFile(artifactPath, `${JSON.stringify(header)}\n`, 'utf8')

  const list = vi.fn(async () => [{ ...header }])
  const persistence = {
    list,
    locate: (stored: { cwd?: string }) => ({
      path: join(
        sessionsRoot,
        encodeProjectSegment(String(stored.cwd)),
        encodeFsSessionSegment(sessionId),
        'session.jsonl',
      ),
    }),
  }
  const registry = {
    list: () => [],
    headers: new Map<string, unknown>(),
    sessionPaths: new Map<string, unknown>(),
    invalidSessionPaths: new Map<string, unknown>(),
    enqueueOperation: (operation: () => unknown) => operation(),
  }
  const services: Record<string, unknown> = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    dshHomePath: (...parts: string[]) => join(home!, ...parts),
  }
  const ctx = {
    get: (name: string) => services[name],
    workspaceRegistry: registry,
    sessions: services.sessions,
    agents: services.agents,
    logger: { warn: vi.fn(), info: vi.fn() },
  }
  return { core: createSessionCore(ctx as never, { home }), list, sessionId, header }
}

describe('Host session catalog scope', () => {
  it('shares one persistence enumeration across artifact lookup and descendant scan', async () => {
    const { core, list, sessionId } = await createCatalogHarness()
    const result = await core.withSessionCatalog(async () => ({
      artifact: await core.readSessionArtifact(sessionId, undefined, { headerOnly: true }),
      descendants: await core.findDescendantSubagents([sessionId]),
    }))
    expect(result.artifact?.meta.id).toBe(sessionId)
    expect(result.descendants).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)

    await core.readSessionArtifact(sessionId, undefined, { headerOnly: true })
    expect(list).toHaveBeenCalledTimes(2)

    await core.withSessionCatalog(() => core.readSessionArtifact(sessionId, undefined, { headerOnly: true }))
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('keeps the shared catalog for nested scopes and clears it after the outer scope', async () => {
    const { core, list, sessionId } = await createCatalogHarness()
    await core.withSessionCatalog(async () => {
      await core.readSessionArtifact(sessionId, undefined, { headerOnly: true })
      await core.withSessionCatalog(async () => {
        await core.findDescendantSubagents([sessionId])
        await core.readSessionArtifact(sessionId, undefined, { headerOnly: true })
      })
    })
    expect(list).toHaveBeenCalledTimes(1)
    await expect(core.withSessionCatalog('not-a-function' as never)).rejects.toThrow(TypeError)
  })
})
