/**
 * Cold-session move coverage for the adapted Host session core.
 *
 * DSH 0.3.0-rc.3 folds the `workingDirectory` projection from
 * `workspace-root/change` events. A cold move rewrites the header cwd, which
 * initializes that projection only when no later event overrides it.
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

async function createColdMoveHarness(
  events: Array<Record<string, unknown>>,
) {
  home = await mkdtemp(join(tmpdir(), 'dsm-cold-move-'))
  const sourceDir = join(home, 'workspaces', 'source')
  const targetDir = join(home, 'workspaces', 'target')
  const sessionsRoot = join(home, 'sessions')
  await mkdir(sourceDir, { recursive: true })
  await mkdir(targetDir, { recursive: true })
  await mkdir(sessionsRoot, { recursive: true })

  const sessionId = 'cold-session'
  const header = {
    version: 4,
    id: sessionId,
    createdAt: 1_700_000_000_000,
    cwd: sourceDir,
    title: 'Cold session',
    isSeeded: false,
  }
  const artifactPath = (cwd: string): string =>
    join(sessionsRoot, encodeProjectSegment(cwd), encodeFsSessionSegment(sessionId), 'session.jsonl')
  const sourcePath = artifactPath(sourceDir)
  const targetPath = artifactPath(targetDir)
  await mkdir(dirname(sourcePath), { recursive: true })
  const lines = [JSON.stringify(header), ...events.map(event => JSON.stringify(event))]
  await writeFile(sourcePath, `${lines.join('\n')}\n`, 'utf8')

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
  const list = vi.fn(async () => [{ ...header }])
  const stat = vi.fn(async (id: string) => id === sessionId
    ? { header: { ...header }, location: { kind: 'jsonl', path: sourcePath } }
    : undefined)
  const persistence = {
    list,
    stat,
    locate: (sessionHeader: { cwd?: string }) => ({ path: artifactPath(String(sessionHeader.cwd)) }),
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
  return {
    core: createSessionCore(ctx as never, { home }),
    sourcePath,
    targetPath,
    targetDir,
    sourceRecord,
    targetRecord,
    list,
    stat,
  }
}

describe('Host session core cold move', () => {
  it('appends workspace-root/change when the cold log already carries one', async () => {
    const harness = await createColdMoveHarness([
      { seq: 0, type: 'workspace-root/change', time: 1, data: { cwd: '/old/workspace' } },
      { seq: 1, type: 'turn/start', time: 2, data: { turn: 1 } },
    ])
    const result = await harness.core.moveSession('cold-session', 'w-target')

    expect(result).toMatchObject({ ok: true, moved: true, workingDirectory: 'recorded' })
    expect(harness.sourceRecord.sessionIds).toEqual([])
    expect(harness.targetRecord.sessionIds).toEqual(['cold-session'])
    const text = await readFile(harness.targetPath, 'utf8')
    const lines = text.trim().split('\n')
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 'cold-session', cwd: harness.targetDir })
    const movedEvents = lines.slice(1).map(line => JSON.parse(line) as { type: string; seq: number; data?: { cwd?: string } })
    expect(movedEvents.at(-1)).toMatchObject({
      type: 'workspace-root/change',
      seq: 2,
      data: { cwd: harness.targetDir },
    })
    expect(existsSync(harness.sourcePath)).toBe(false)
  })

  it('keeps a cold log without a cwd override header-only', async () => {
    const harness = await createColdMoveHarness([
      { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    ])
    const result = await harness.core.moveSession('cold-session', 'w-target')

    expect(result).toMatchObject({ ok: true, moved: true, workingDirectory: 'header-only' })
    const text = await readFile(harness.targetPath, 'utf8')
    const lines = text.trim().split('\n')
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 'cold-session', cwd: harness.targetDir })
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]!)).toMatchObject({ type: 'turn/start' })
  })

  it('resolves a cold move through single-session persistence.stat without listing the library', async () => {
    const harness = await createColdMoveHarness([
      { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    ])
    const result = await harness.core.moveSession('cold-session', 'w-target')

    expect(result).toMatchObject({ ok: true, moved: true, workingDirectory: 'header-only' })
    expect(harness.stat).toHaveBeenCalledTimes(1)
    expect(harness.stat).toHaveBeenCalledWith('cold-session')
    expect(harness.list).not.toHaveBeenCalled()
    expect(harness.targetRecord.sessionIds).toEqual(['cold-session'])
    expect(existsSync(harness.sourcePath)).toBe(false)
    expect(existsSync(harness.targetPath)).toBe(true)
  })

  it('fails closed when persistence.stat misses without listing or mutating the library', async () => {
    const harness = await createColdMoveHarness([
      { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    ])
    harness.stat.mockResolvedValue(undefined)

    await expect(harness.core.moveSession('cold-session', 'w-target')).rejects.toMatchObject({
      code: 'session-not-found',
    })
    expect(harness.stat).toHaveBeenCalledTimes(1)
    expect(harness.list).not.toHaveBeenCalled()
    expect(harness.sourceRecord.sessionIds).toEqual(['cold-session'])
    expect(harness.targetRecord.sessionIds).toEqual([])
    expect(existsSync(harness.sourcePath)).toBe(true)
    expect(existsSync(harness.targetPath)).toBe(false)
  })
})
