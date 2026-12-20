import { describe, expect, it, vi } from 'vitest'
import { beginProjectionCacheDeletion } from '../src/host/session/projection-cache.js'

function makeTable(identity = { createdAt: 1_700_000_000_000, cwd: '/old', isSeeded: false }) {
  const records = new Map<string, { identity: typeof identity }>([['s1', { identity }]])
  const writes: Array<{ id: string; identity: unknown }> = []
  const table = {
    get: (id: string) => records.get(id),
    put: vi.fn(async (id: string, record: { identity: typeof identity }) => {
      writes.push({ id, identity: record.identity })
      records.set(id, record)
    }),
    delete: vi.fn(async (id: string) => {
      records.delete(id)
    }),
  }
  return { table, writes }
}

describe('projection cache deletion guard', () => {
  it('drops a delayed write for the deleted lifecycle but allows a recreated identity', async () => {
    const { table, writes } = makeTable()
    const deletion = beginProjectionCacheDeletion({ requireTable: () => table }, 's1', undefined)
    expect(writes).toEqual([])

    await table.put('s1', { identity: { createdAt: 1_700_000_000_000, cwd: '/old', isSeeded: false } })
    expect(writes).toEqual([])

    const recreated = { identity: { createdAt: 1_700_000_000_001, cwd: '/old', isSeeded: false } }
    await table.put('s1', recreated)
    expect(writes).toEqual([{ id: 's1', identity: recreated.identity }])

    await deletion?.remove()
    expect(table.delete).toHaveBeenCalledWith('s1')
  })

  it('restores the previous guard state on rollback if the session artifact remains', async () => {
    const { table, writes } = makeTable()
    const deletion = beginProjectionCacheDeletion({ requireTable: () => table }, 's1', undefined)
    const original = { identity: { createdAt: 1_700_000_000_000, cwd: '/old', isSeeded: false } }

    await table.put('s1', original)
    expect(writes).toEqual([])

    deletion?.rollback()
    await table.put('s1', original)
    expect(writes).toEqual([{ id: 's1', identity: original.identity }])
  })

  it('returns no guard when the current cache table surface is unavailable', () => {
    expect(beginProjectionCacheDeletion(undefined, 's1', undefined)).toBeUndefined()
    expect(beginProjectionCacheDeletion({}, 's1', undefined)).toBeUndefined()
  })
})
