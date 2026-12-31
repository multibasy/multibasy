import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const write = vi.hoisted(() => vi.fn())
vi.mock('@/lib/server-capacity', () => ({
  MAX_FLOOR_GB: 100_000,
  writeCapacityFloors: write,
  readCapacityFloors: async () => ({ memoryFloorGb: 0.8, diskFloorGb: 6 }),
  freeMemoryGb: async () => 5,
  freeDiskGb: async () => 30,
}))
vi.mock('@/lib/access', () => ({ requirePanelOwner: async () => ({ session: { user: { id: 'o', email: 'o@x' } } }), recordAudit: vi.fn() }))

import { GET, PUT } from '@/app/api/admin/capacity/route'

const request = (body?: unknown) =>
  new NextRequest('http://panel/api/admin/capacity', body === undefined ? undefined : { method: 'PUT', body: JSON.stringify(body) })

beforeEach(() => write.mockClear())

describe('the room that must stay free', () => {
  it('shows the floors in force and what is free', async () => {
    expect(await (await GET(request())).json()).toEqual({ memoryFloorGb: 0.8, diskFloorGb: 6, freeMemoryGb: 5, freeDiskGb: 30, notSeparated: [], networkHelp: expect.any(String) })
  })

  it('stores two numbers, fractions and zero included', async () => {
    expect((await PUT(request({ memoryFloorGb: 0.5, diskFloorGb: 0 }))).status).toBe(200)
    expect(write).toHaveBeenCalledWith({ memoryFloorGb: 0.5, diskFloorGb: 0 })
  })

  it.each([
    ['a negative one', { memoryFloorGb: -1, diskFloorGb: 5 }],
    ['an emptied field', { memoryFloorGb: null, diskFloorGb: 5 }],
    ['one left out', { memoryFloorGb: 1 }],
    ['text', { memoryFloorGb: '1', diskFloorGb: 5 }],
  ])('refuses %s and stores nothing', async (_name, body) => {
    expect((await PUT(request(body))).status).toBe(400)
    expect(write).not.toHaveBeenCalled()
  })
})
