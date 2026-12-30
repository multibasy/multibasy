import { describe, expect, it, vi } from 'vitest'

const must = vi.fn()
vi.mock('@/lib/shell', () => ({ must: (...args: unknown[]) => must(...args) }))

import { masterContainer } from '@/lib/master-containers'

const answer = (project: string, names: string) =>
  must.mockReset().mockResolvedValueOnce(`${project}\n`).mockResolvedValueOnce(names)

describe('finding the master database container', () => {
  it('asks for the service within the panel’s own compose project', async () => {
    answer('abc123', 'db-abc123-0001\n')
    expect(await masterContainer('db', 'self')).toBe('db-abc123-0001')
    expect(must.mock.calls[1][2]).toContain('label=com.docker.compose.project=abc123')
    expect(must.mock.calls[1][2]).toContain('label=com.docker.compose.service=db')
  })

  it('fails rather than guess', async () => {
    answer('abc123', 'one\ntwo\n')
    await expect(masterContainer('db', 'self')).rejects.toThrow('found 2')
    answer('abc123', '')
    await expect(masterContainer('db', 'self')).rejects.toThrow('found 0')
    answer('', '')
    await expect(masterContainer('db', 'self')).rejects.toThrow('not running under compose')
  })
})
