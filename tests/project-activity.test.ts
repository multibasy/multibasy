import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { update: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

import { recordProjectActivity } from '@/lib/project-activity'

describe('recordProjectActivity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('writes lastActiveAt', async () => {
    await recordProjectActivity('write-test', 1000)
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'write-test' }, data: { lastActiveAt: new Date(1000) } })
  })

  it('throttles repeated calls for the same project within the window', async () => {
    await recordProjectActivity('throttle-test', 1000)
    await recordProjectActivity('throttle-test', 1000 + 60_000) // one minute later, still inside the window
    expect(db.project.update).toHaveBeenCalledTimes(1)
  })

  it('writes again once the throttle window has passed', async () => {
    await recordProjectActivity('window-test', 1000)
    await recordProjectActivity('window-test', 1000 + 6 * 60_000)
    expect(db.project.update).toHaveBeenCalledTimes(2)
  })

  it('tracks each project independently', async () => {
    await recordProjectActivity('a', 1000)
    await recordProjectActivity('b', 1000)
    expect(db.project.update).toHaveBeenCalledTimes(2)
  })

  it('never throws when the write fails', async () => {
    db.project.update.mockRejectedValueOnce(new Error('db down'))
    await expect(recordProjectActivity('p2', 2000)).resolves.toBeUndefined()
  })
})
