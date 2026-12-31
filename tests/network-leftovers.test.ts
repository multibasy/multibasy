import { describe, expect, it, vi } from 'vitest'

const calls: string[][] = []
vi.mock('node:child_process', () => ({
  execFile: (_cmd: string, args: string[], _options: unknown, done: (error: Error | null, out?: unknown) => void) => {
    calls.push(args)
    if (args[1] === 'ls') return done(null, { stdout: 'multibasy-room-aa-0\nmultibasy-room-bb-0\nmy-multibasy-room-x\n' })
    if (args[1] === 'inspect') return done(null, { stdout: args.at(-1) === 'multibasy-room-aa-0' ? '0\n' : '1\n' })
    done(null, { stdout: '' })
  },
}))

import { markNotSeparated, notSeparated, removeLeftoverProbes } from '@/lib/network-room'

describe('networks left by an interrupted count', () => {
  it('are removed when empty, and nothing else is', async () => {
    await removeLeftoverProbes()
    expect(calls.filter((args) => args[1] === 'rm').map((args) => args[2])).toEqual(['multibasy-room-aa-0'])
  })
})

describe('the projects named as not separated', () => {
  it('lists each once and drops it when it is done', () => {
    markNotSeparated('a', true)
    markNotSeparated('a', true)
    markNotSeparated('b', true)
    expect(notSeparated()).toEqual(['a', 'b'])
    markNotSeparated('a', false)
    expect(notSeparated()).toEqual(['b'])
  })
})
