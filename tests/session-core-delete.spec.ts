/**
 * Real cold-session deletion through the adapted Host session core.
 *
 * Route tests replace the core with a mock; these cases exercise artifact
 * discovery, workspace/archive cleanup and the projection-cache fallback
 * against a temporary DSH_HOME without touching any real profile.
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

async function createDeleteHarness({ active = false, cacheFile = false } = {}) {
  home = await mkdtemp(join(tmpdir(), 'dsm-delete-'))
  const workspaceDir = join(home, 'workspace')
  const sessionId = 'cold-delete'
  const header = {
    version: 4,
    id: sessionId,
    createdAt: 1_700_000_000_000,
    cwd: workspaceDir,
    title: 'Cold delete',
    isSeeded: false,
  }
  const artifactPath = join(
    home,
    'sessions',
    encodeProjectSegment(workspaceDir),
    encodeFsSessionSegment(sessionId),
    'session.jsonl',
  )
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(dirname(artifactPath), { recursive: true })
  await writeFile(
    artifactPath,
    `${JSON.stringify(header)}\n${JSON.stringify({ seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } })}\n`,
    'utf8',
  )
  const cachePath = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  if (cacheFile) {
    await mkdir(dirname(cachePath), { recursive: true })
    await writeFile(cachePath, '{"identity":{"cwd":"old"}}\n', 'utf8')
  }

  const record = { sessionIds: [sessionId] }
  const detachSession = vi.fn(async (id: string) => {
    record.sessionIds = record.sessionIds.filter(entry => entry !== id)
  })
  const unarchiveSession = vi.fn(async () => undefined)
  const registry = {
    list: () => [{ id: 'w-source', path: workspaceDir, record, detachSession }],
    headers: new Map<string, unknown>(),
    sessionPaths: new Map<string, unknown>(),
    invalidSessionPaths: new Map<string, unknown>(),
    enqueueOperation: (operation: () => unknown) => operation(),
    unarchiveSession,
  }
  const list = vi.fn(async () => [{ header: { ...header } }])
  const persistence = {
    list,
    locate: (stored: { cwd?: string }) => ({
      path: join(
        home!,
        'sessions',
        encodeProjectSegment(String(stored.cwd)),
        encodeFsSessionSegment(sessionId),
        'session.jsonl',
      ),
    }),
  }
  const liveSession = active ? { header: { ...header }, activeTurn: { turn: 1 } } : undefined
  const sessions = { get: (id: string) => (id === sessionId ? liveSession : undefined) }
  const agents = { get: () => undefined }
  const emits: unknown[][] = []
  const services: Record<string, unknown> = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    sessions,
    agents,
    dshHomePath: (...parts: string[]) => join(home!, ...parts),
  }
  const ctx = {
    get: (name: string) => services[name],
    logger: { warn: vi.fn(), info: vi.fn() },
    emit: (...args: unknown[]) => { emits.push(args) },
  }
  return {
    core: createSessionCore(ctx as never, { home }),
    record,
    detachSession,
    unarchiveSession,
    emits,
    artifactPath,
    cachePath,
  }
}

describe('Host session core cold delete', () => {
  it('removes the artifact, workspace membership and archive reference without cache warnings', async () => {
    const harness = await createDeleteHarness()
    const result = await harness.core.deleteSession('cold-delete', {
      allowed: new Set(['cold-delete']),
    })

    expect(result).toMatchObject({
      ok: true,
      sessionId: 'cold-delete',
      wasLive: false,
      filesRemoved: true,
      deletedSubagents: [],
      subagentCount: 0,
    })
    expect(result.warning).toBeUndefined()
    expect(result.warnings).toBeUndefined()
    expect(harness.detachSession).toHaveBeenCalledWith('cold-delete')
    expect(harness.record.sessionIds).toEqual([])
    expect(harness.unarchiveSession).toHaveBeenCalledWith('cold-delete')
    expect(existsSync(harness.artifactPath)).toBe(false)
    expect(harness.emits).toContainEqual(['api-session/removed', 'cold-delete'])
  })

  it('reports an unremovable projection cache instead of hiding it behind a missing fallback', async () => {
    const harness = await createDeleteHarness({ cacheFile: true })
    const result = await harness.core.deleteSession('cold-delete', {
      allowed: new Set(['cold-delete']),
    })

    expect(result.ok).toBe(true)
    expect(result.filesRemoved).toBe(true)
    expect(result.warning).toContain('会话已删除，但未能清理投影缓存')
    expect(result.warning).toContain('宿主投影缓存删除接口不可用')
    expect(result.warning).not.toContain('existsSync')
    expect(await readFile(harness.cachePath, 'utf8')).toBe('{"identity":{"cwd":"old"}}\n')
    expect(existsSync(harness.artifactPath)).toBe(false)
  })

  it('refuses an active session without a stop interface and keeps the artifact and membership', async () => {
    const harness = await createDeleteHarness({ active: true })
    await expect(harness.core.deleteSession('cold-delete', {
      allowed: new Set(['cold-delete']),
    })).rejects.toThrow('无法安全停止运行中的会话')

    expect(existsSync(harness.artifactPath)).toBe(true)
    expect(harness.record.sessionIds).toEqual(['cold-delete'])
    expect(harness.detachSession).not.toHaveBeenCalled()
    expect(harness.unarchiveSession).not.toHaveBeenCalled()
    expect(harness.emits).toEqual([])
  })
})
