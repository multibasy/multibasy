import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { update: vi.fn(), updateMany: vi.fn() } }))
const deploy = vi.hoisted(() => vi.fn())
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/project', () => ({ deployProject: deploy }))

import { deployState, startDeploy } from '@/lib/deploy-jobs'

const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => vi.clearAllMocks())

describe('a background deploy', () => {
  it('keeps the error for the page, and a second try replaces it', async () => {
    deploy.mockResolvedValueOnce({ success: false, error: 'image not found' }).mockResolvedValueOnce({ success: true })
    await startDeploy('p1')
    expect(deployState('p1', 'provisioning')).toEqual({ running: true, error: null })
    await settled()
    expect(deployState('p1', 'failed')).toEqual({ running: false, error: 'image not found' })
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { status: 'failed' } })

    await startDeploy('p1')
    await settled()
    expect(deployState('p1', 'active')).toEqual({ running: false, error: null })
  })

  it('does not start twice while one is running', async () => {
    deploy.mockReturnValue(new Promise(() => {}))
    await startDeploy('p2')
    await startDeploy('p2')
    expect(deploy).toHaveBeenCalledTimes(1)
  })

  it('says a deploy was interrupted when the panel forgot it', () => {
    expect(deployState('gone', 'provisioning').error).toContain('restarted')
  })
})
