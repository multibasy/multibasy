import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { listEngines } from '@/lib/engines'
import { engineLacks, guardedPath } from '@/lib/engines/guard'
import type { Capability } from '@/lib/engines/types'

const CAPABILITIES: Capability[] = ['sql', 'studio', 'keys', 'oauth', 'functions', 'pitr', 'cron']

describe('endpoints by engine', () => {
  it('knows which capability a path needs', () => {
    expect(guardedPath('http://panel/api/projects/p1/env?x=1')).toEqual({ project: 'p1', needs: 'sql' })
    expect(guardedPath('http://panel/api/platform/projects/slug-1/upgrade')).toEqual({ project: 'slug-1', needs: 'sql' })
    expect(guardedPath('http://panel/api/projects/p1/backups/import')).toEqual({ project: 'p1', needs: 'sql' })
    expect(guardedPath('http://panel/api/projects/p1/keys/rotate')?.needs).toBe('keys')
  })

  it('leaves the shared operations open', () => {
    for (const path of ['', '/pause', '/resume', '/backups', '/backups/b1/restore', '/logs', '/usage', '/domain']) {
      expect(guardedPath(`http://panel/api/projects/p1${path}`)).toBeNull()
    }
  })

  it('agrees with what each engine says it can do', () => {
    for (const engine of listEngines()) {
      for (const capability of CAPABILITIES) {
        expect(engineLacks(engine.id, capability), `${engine.id} ${capability}`).toBe(!engine.capabilities.has(capability))
      }
    }
  })

  it('treats a row without an engine as a database stack', () => {
    expect(engineLacks(undefined, 'sql')).toBe(false)
  })
})
