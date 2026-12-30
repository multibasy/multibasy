import { NextRequest } from 'next/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/access', () => ({
  recordAudit: vi.fn(),
  requireProjectPermission: vi.fn(async () => ({ session: { user: {} }, project: {} })),
}))
vi.mock('@/lib/db', () => ({ prisma: {} }))

import { PUT } from '@/app/api/projects/[id]/storage/s3/route'

const put = (body: string) =>
  PUT(new NextRequest('http://panel.test/api/projects/p/storage/s3', { method: 'PUT', body }), { params: Promise.resolve({ id: 'p' }) })

describe('the upload limit', () => {
  it('answers 400 to any body without a usable number', async () => {
    for (const body of ['null', '', 'not json', '[]', '{"fileSizeLimitMb":0}', '{"fileSizeLimitMb":"5"}']) {
      expect((await put(body)).status, body).toBe(400)
    }
  })
})
