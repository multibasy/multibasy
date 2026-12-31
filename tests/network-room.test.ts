import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls: string[][] = []
let room = 0
let failure = 'all predefined address pools have been fully subnetted'

vi.mock('node:child_process', () => ({
  execFile: (_cmd: string, args: string[], _options: unknown, done: (e: unknown, r?: unknown) => void) => {
    calls.push(args)
    if (args[1] === 'create' && calls.filter((c) => c[1] === 'create').length > room) return done(Object.assign(new Error('failed'), { stderr: failure }))
    done(null, { stdout: '', stderr: '' })
  },
}))

import { freeNetworks } from '../src/lib/network-room'

describe('how many networks are left', () => {
  beforeEach(() => {
    calls.length = 0
    failure = 'all predefined address pools have been fully subnetted'
  })

  it('counts what can be made and removes every one of them', async () => {
    room = 2
    expect(await freeNetworks(5)).toBe(2)
    expect(calls.filter((c) => c[1] === 'rm').map((c) => c[2])).toEqual(calls.filter((c) => c[1] === 'create').slice(0, 2).map((c) => c[2]))
  })

  it('says it does not know when Docker fails for another reason', async () => {
    room = 0
    failure = 'Cannot connect to the Docker daemon'
    expect(await freeNetworks(2)).toBeNull()
  })
})
