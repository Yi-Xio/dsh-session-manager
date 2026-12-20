/**
 * Live-session move coverage for the adapted Host session core.
 *
 * The route tests mock this core; these tests run the real move path with a
 * temporary DSH_HOME, a plain JSONL artifact, and minimal official-service
 * doubles. They pin the rehome fallback after the artifact and workspace
 * membership have been swapped, including cleanup of the source directory
 * when its lock inode was hardlinked into the target.
 */
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

async function createLiveMoveHarness({ sourceLock = false, withWorkingDirectory = false } = {}) {
  home = await mkdtemp(join(tmpdir(), 'dsm-live-move-'))
  const sourceDir = join(home, 'workspaces', 'source')
  const targetDir = join(home, 'workspaces', 'target')
  const sessionsRoot = join(home, 'sessions')
  await mkdir(sourceDir, { recursive: true })
  await mkdir(targetDir, { recursive: true })
  await mkdir(sessionsRoot, { recursive: true })

  const sessionId = 'live-session'
  const header = {
    version: 4,
    id: sessionId,
    createdAt: 1_700_000_000_000,
    cwd: sourceDir,
    title: 'Live session',
    isSeeded: false,
  }
  const artifactPath = (cwd: string): string =>
    join(sessionsRoot, encodeProjectSegment(cwd), encodeFsSessionSegment(sessionId), 'session.jsonl')
  const sourcePath = artifactPath(sourceDir)
  const targetPath = artifactPath(targetDir)
  await mkdir(dirname(sourcePath), { recursive: true })
  await writeFile(
    sourcePath,
    `${JSON.stringify(header)}\n${JSON.stringify({ seq: 0, type: 'turn/start', data: { turn: 1 } })}\n`,
    'utf8',
  )

  let sourceLockStat: { dev: bigint; ino: bigint } | undefined
  if (sourceLock) {
    const lockPath = join(dirname(sourcePath), 'session.lock')
    await writeFile(lockPath, '')
    const stat = await lstat(lockPath, { bigint: true })
    sourceLockStat = { dev: stat.dev, ino: stat.ino }
  }

  const sourceRecord = { sessionIds: [sessionId] }
  const targetRecord = { sessionIds: [] as string[] }
  const sourceEntity = {
    id: 'w-source',
    path: sourceDir,
    record: sourceRecord,
    detachSession: vi.fn(async (id: string) => {
      sourceRecord.sessionIds = sourceRecord.sessionIds.filter(entry => entry !== id)
    }),
  }
  const targetEntity = {
    id: 'w-target',
    path: targetDir,
    record: targetRecord,
    attachSession: vi.fn(async (id: string) => {
      targetRecord.sessionIds.push(id)
    }),
  }
  const registry = {
    list: () => [sourceEntity, targetEntity],
    enqueueOperation: (operation: () => unknown) => operation(),
    headers: new Map<string, unknown>(),
    sessionPaths: new Map<string, unknown>(),
    invalidSessionPaths: new Map<string, unknown>(),
  }
  const liveHeader = { ...header }
  const append = vi.fn()
  const liveSession = { header: liveHeader, append }
  const writer: {
    header: Record<string, unknown>
    lease?: { held: { kind: string; handle: { stat: () => Promise<{ dev: bigint; ino: bigint }> } } }
  } = { header: { ...header } }
  if (sourceLockStat !== undefined) {
    writer.lease = {
      held: { kind: 'posix', handle: { stat: async () => sourceLockStat! } },
    }
  }
  const persistence = {
    list: async () => [{ ...header }],
    stat: async (id: string) => id === sessionId ? { header: { ...header } } : undefined,
    locate: (sessionHeader: { cwd?: string }) => ({
      path: artifactPath(String(sessionHeader.cwd)),
    }),
    tracker: { writers: new Map([[sessionId, writer]]) },
  }
  const sessions = {
    get: (id: string) => (id === sessionId ? liveSession : undefined),
    flush: vi.fn(async () => undefined),
  }
  const agent = { id: sessionId }
  const agents = { get: () => (withWorkingDirectory ? agent : undefined) }
  const workingDirectory = {
    set: vi.fn(async (_agent: unknown, path: string) => path),
  }
  const projectionCache = {
    write: vi.fn(async () => undefined),
    requireTable: () => ({
      get: () => undefined,
      put: async () => undefined,
      delete: vi.fn(async () => undefined),
    }),
  }
  const services: Record<string, unknown> = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    sessions,
    agents,
    dshHomePath: (...parts: string[]) => join(home!, ...parts),
    ...(withWorkingDirectory ? { workingDirectory } : {}),
    sessionProjectionCache: projectionCache,
  }
  const ctx = {
    get: (name: string) => services[name],
    workspaceRegistry: registry,
    sessions,
    agents,
    logger: { warn: vi.fn(), info: vi.fn() },
  }
  return {
    core: createSessionCore(ctx as never, { home }),
    sourcePath,
    targetPath,
    sourceLockStat,
    sourceRecord,
    targetRecord,
    writer,
    liveSession,
    append,
    targetDir,
    agent,
    workingDirectory,
    projectionCache,
  }
}

describe('Host session core live move', () => {
  it('records the working-directory change on a live move without a missing-helper error', async () => {
    const harness = await createLiveMoveHarness()
    const result = await harness.core.moveSession('live-session', 'w-target')

    expect(result).toMatchObject({
      ok: true,
      moved: true,
      toWorkspaceId: 'w-target',
      fromWorkspaceIds: ['w-source'],
      workingDirectory: 'recorded',
      restartRequired: false,
    })
    expect(harness.sourceRecord.sessionIds).toEqual([])
    expect(harness.targetRecord.sessionIds).toEqual(['live-session'])
    expect(harness.writer.header).toMatchObject({ id: 'live-session', cwd: harness.targetDir })
    expect(harness.liveSession.header).toMatchObject({ id: 'live-session', cwd: harness.targetDir })
    expect(harness.append).toHaveBeenCalledWith('workspace-root/change', { cwd: harness.targetDir })
    const movedText = await readFile(harness.targetPath, 'utf8')
    expect(JSON.parse(movedText.slice(0, movedText.indexOf('\n')))).toMatchObject({ id: 'live-session', cwd: harness.targetDir })
    expect(existsSync(harness.sourcePath)).toBe(false)
    await expect(lstat(dirname(harness.sourcePath))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('removes the emptied source directory while keeping the linked lock inode in the target', async () => {
    const harness = await createLiveMoveHarness({ sourceLock: true })
    const result = await harness.core.moveSession('live-session', 'w-target')

    expect(result).toMatchObject({ ok: true, moved: true, workingDirectory: 'recorded', restartRequired: false })
    expect(harness.sourceLockStat).toBeDefined()
    const targetLock = await lstat(join(dirname(harness.targetPath), 'session.lock'), { bigint: true })
    expect(targetLock.isFile()).toBe(true)
    expect(targetLock.dev).toBe(harness.sourceLockStat!.dev)
    expect(targetLock.ino).toBe(harness.sourceLockStat!.ino)
    expect(existsSync(harness.targetPath)).toBe(true)
    await expect(lstat(dirname(harness.sourcePath))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('routes the live move through the host workingDirectory service when available', async () => {
    const harness = await createLiveMoveHarness({ withWorkingDirectory: true })
    const result = await harness.core.moveSession('live-session', 'w-target')

    expect(result).toMatchObject({ ok: true, moved: true, workingDirectory: 'synced', restartRequired: false })
    expect(harness.workingDirectory.set).toHaveBeenCalledWith(harness.agent, harness.targetDir)
    expect(harness.append).not.toHaveBeenCalled()
  })

  it('checkpoints the live session projection after its working directory is rehomed', async () => {
    const harness = await createLiveMoveHarness()
    const result = await harness.core.moveSession('live-session', 'w-target')

    expect(result).toMatchObject({ ok: true, moved: true, workingDirectory: 'recorded' })
    expect(harness.projectionCache.write).toHaveBeenCalledTimes(1)
    expect(harness.projectionCache.write).toHaveBeenCalledWith(harness.liveSession)
  })
})
