import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { ensurePanelFileRoute } from '../src/lib/traefik'

const saved = { ...process.env }
let dir = ''
afterEach(async () => {
  process.env = { ...saved }
  await rm(dir, { recursive: true, force: true })
})

async function route(aliases?: string) {
  dir = await mkdtemp(path.join(os.tmpdir(), 'alias-'))
  process.env.TRAEFIK_DYNAMIC_PATH = dir
  process.env.AUTH_URL = 'https://panel.example.com'
  if (aliases) process.env.PANEL_ALIASES = aliases
  else delete process.env.PANEL_ALIASES
  const file = await ensurePanelFileRoute()
  return readFile(file!, 'utf8')
}

describe('other names of the panel', () => {
  it('redirect to the panel host, without asking for a certificate', async () => {
    const out = await route('other.example.com, bad`name, panel.example.com')
    expect(out).toContain('rule: Host(`other.example.com`)\n')
    expect(out).toContain('replacement: "https://panel.example.com/${1}"')
    expect(out).not.toContain('bad')
    expect(out.match(/certResolver/g)).toHaveLength(1)
  })

  it('add nothing when there are none', async () => {
    expect(await route()).not.toContain('-alias')
  })
})
