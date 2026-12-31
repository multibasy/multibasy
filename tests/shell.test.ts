/**
 * Found by a real bug (auto-sleep-runtime.ts's batched foreign-container check, specs/018): run's
 * old 20_000-char stdout cap silently dropped the earliest lines of a `docker inspect` over more
 * than a handful of containers, long before anything resembling a runaway stream.
 */
import { describe, expect, it } from 'vitest'
import { run } from '@/lib/shell'

describe('run', () => {
  it('keeps output well past the old 20_000-char cap - a real batched docker inspect crossed that at five test projects alone', async () => {
    const marker = 'FIRST-LINE-MARKER'
    const padding = 'x'.repeat(30_000)
    const { code, stdout } = await run('node', ['-e', `process.stdout.write(${JSON.stringify(marker)} + "\\n" + ${JSON.stringify(padding)})`])
    expect(code).toBe(0)
    expect(stdout).toContain(marker)
    expect(stdout.length).toBeGreaterThan(30_000)
  })
})
