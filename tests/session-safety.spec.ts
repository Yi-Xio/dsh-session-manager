/**
 * Direct safety contracts for the Host session helpers.
 *
 * These checks use only temporary directories and synthetic bytes: Zstd frame
 * boundaries, session-directory confinement and Git worktree refusal must
 * fail closed before the destructive move/delete core touches an artifact.
 */
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { assertSessionDirectory, encodeFsSessionSegment, encodeProjectSegment } from '../src/host/session/session-files.js'
import { assertWorktreeMoveSafe } from '../src/host/session/worktree-safety.js'
import { decompressAllZstdFrames, scanZstdFrames } from '../src/host/session/zstd-frames.js'

const temps: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('Zstandard session frames', () => {
  it('scans and decodes concatenated frames while flagging a torn tail', async () => {
    const first = zstdCompressSync(Buffer.from('{"id":"s1"}\n', 'utf8'))
    const second = zstdCompressSync(Buffer.from('{"seq":0}\n{"seq":1}\n', 'utf8'))
    const complete = Buffer.concat([first, second])
    const scan = scanZstdFrames(complete)
    expect(scan).toEqual({
      frames: [
        { start: 0, end: first.length },
        { start: first.length, end: complete.length },
      ],
    })
    const all = await decompressAllZstdFrames(complete)
    expect(all.frameCount).toBe(2)
    expect(all.content.toString('utf8')).toBe('{"id":"s1"}\n{"seq":0}\n{"seq":1}\n')
    expect(all.torn).toBe(false)

    const truncated = complete.subarray(0, complete.length - 1)
    const partialScan = scanZstdFrames(truncated)
    expect(partialScan.frames).toEqual([{ start: 0, end: first.length }])
    expect(partialScan.tornStart).toBe(first.length)
    const partial = await decompressAllZstdFrames(truncated)
    expect(partial.frameCount).toBe(1)
    expect(partial.torn).toBe(true)
  })

  it('rejects corrupt frame magic and reserved block types', () => {
    const valid = zstdCompressSync(Buffer.from('ok\n', 'utf8'))
    const badMagic = Buffer.from(valid)
    badMagic.writeUInt32LE(0x01020304, 0)
    expect(() => scanZstdFrames(badMagic)).toThrow('invalid frame magic')

    // 4-byte magic, frame descriptor with reserved block type 3 and last-block set.
    const reservedBlock = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x07, 0x00, 0x00])
    expect(() => scanZstdFrames(reservedBlock)).toThrow('reserved block type')
  })
})

describe('session directory confinement', () => {
  it('accepts only a canonical sessions/<project>/<session> directory', async () => {
    const root = join(await tempDir('dsm-files-'), 'sessions')
    const project = join(root, encodeProjectSegment('/workspace/a'))
    const directory = join(project, encodeFsSessionSegment('session-a'))
    await mkdir(directory, { recursive: true })

    await expect(assertSessionDirectory(root, directory, 'session-a')).resolves.toBe(directory)
    await expect(assertSessionDirectory(root, project, 'session-a')).rejects.toThrow('超出允许范围')
    await expect(assertSessionDirectory(root, join(project, encodeFsSessionSegment('other')), 'session-a'))
      .rejects.toThrow('超出允许范围')
  })

  it('refuses a symlinked session directory before destructive cleanup', async () => {
    const base = await tempDir('dsm-files-link-')
    const root = join(base, 'sessions')
    const project = join(root, encodeProjectSegment('/workspace/a'))
    const outside = join(base, 'outside')
    const link = join(project, encodeFsSessionSegment('session-a'))
    await mkdir(project, { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, link)

    await expect(assertSessionDirectory(root, link, 'session-a')).rejects.toThrow('不能是符号链接')
  })
})

describe('Git worktree move safety', () => {
  it('refuses a directory containing a .git indirection before any artifact rewrite', async () => {
    const dir = await tempDir('dsm-worktree-')
    const ctx = { get: () => undefined }
    const header = { id: 'session-a', cwd: dir }
    const content = `${JSON.stringify(header)}\n${JSON.stringify({ seq: 0, type: 'turn/start' })}\n`
    await expect(assertWorktreeMoveSafe(ctx, 'session-a', header, content)).resolves.toBeUndefined()

    await symlink('../actual-git-dir', join(dir, '.git'))
    await expect(assertWorktreeMoveSafe(ctx, 'session-a', header, content))
      .rejects.toMatchObject({ code: 'worktree-move-unsupported' })
  })
})
