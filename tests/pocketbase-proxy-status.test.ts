/**
 * readProxyStatusChecked against the real filesystem, not a mock - the coordinator's own review
 * of PR 48 pointed out that mocking readFile to reject exercises a failure the real function never
 * produces (it always resolves, swallowing errors to `{}`). These write real files under a temp
 * dir and call the real reader, the same shape report() in proxy.mjs actually writes.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let base = ''
vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => path.join(base, 'projects') }))

import { readProxyStatus, readProxyStatusChecked } from '@/lib/engines/pocketbase/docker'

const statusPath = () => path.join(base, 'shared', 'pocketbase', 'status', 'status.json')

describe('readProxyStatusChecked / readProxyStatus (real filesystem)', () => {
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'proxy-status-'))
  })
  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  it('reads a fresh, real status.json written in report()\'s own shape', async () => {
    await mkdir(path.dirname(statusPath()), { recursive: true })
    await writeFile(statusPath(), JSON.stringify({
      generatedAt: new Date().toISOString(),
      projects: { 'p-pb': { running: true, lastActiveAt: '2027-01-01T00:00:00.000Z' } },
    }))
    const checked = await readProxyStatusChecked()
    expect(checked?.entries['p-pb'].running).toBe(true)
    expect(await readProxyStatus()).toEqual({ 'p-pb': { running: true, lastActiveAt: '2027-01-01T00:00:00.000Z' } })
  })

  it('the file never having existed is unreadable, not empty', async () => {
    expect(await readProxyStatusChecked()).toBeNull()
    expect(await readProxyStatus()).toEqual({}) // wake.ts's own permissive fallback
  })

  it('broken JSON is unreadable, not empty', async () => {
    await mkdir(path.dirname(statusPath()), { recursive: true })
    await writeFile(statusPath(), '{ not json')
    expect(await readProxyStatusChecked()).toBeNull()
    expect(await readProxyStatus()).toEqual({})
  })

  it.skipIf(process.getuid?.() === 0)('a file with no permission to read is unreadable, not empty', async () => {
    // Root ignores file permissions entirely, so this would be a false pass running as root (CI).
    await mkdir(path.dirname(statusPath()), { recursive: true })
    await writeFile(statusPath(), JSON.stringify({ generatedAt: new Date().toISOString(), projects: {} }), { mode: 0o000 })
    try {
      expect(await readProxyStatusChecked()).toBeNull()
    } finally {
      await writeFile(statusPath(), '{}', { mode: 0o644 }).catch(() => undefined) // let afterEach's rm succeed
    }
  })

  it('a stale generatedAt - the proxy may have stopped writing - is unreadable, not empty', async () => {
    await mkdir(path.dirname(statusPath()), { recursive: true })
    await writeFile(statusPath(), JSON.stringify({
      generatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      projects: { 'p-pb': { running: true, lastActiveAt: '2027-01-01T00:00:00.000Z' } },
    }))
    expect(await readProxyStatusChecked()).toBeNull()
    // wake.ts's own ranking falls back to an arbitrary pick either way - never refuses a wake over this.
    expect(await readProxyStatus()).toEqual({})
  })

  it('the old flat shape (no generatedAt/projects wrapper, from before this change) is unreadable, not empty', async () => {
    await mkdir(path.dirname(statusPath()), { recursive: true })
    await writeFile(statusPath(), JSON.stringify({ 'p-pb': { running: true, lastActiveAt: '2027-01-01T00:00:00.000Z' } }))
    expect(await readProxyStatusChecked()).toBeNull()
  })
})
