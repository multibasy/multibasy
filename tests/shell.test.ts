/**
 * Found by a real bug (auto-sleep-runtime.ts's batched foreign-container check, specs/018): run's
 * old blanket 20_000-char stdout cap silently dropped the earliest lines of a `docker inspect` over
 * more than a handful of containers - `docker ps -a` lists the newest container first, so a freshly
 * attached foreign container (exactly what that check exists to catch) was the one most likely cut.
 *
 * The default (no `full`) stays a short tail - right for an error message or a log, where only the
 * end matters. `full: true` is for a caller where every line matters and none should be favored by
 * position: it never truncates, and fails outright past a generous limit rather than return
 * something that looks complete but is not.
 */
import { describe, expect, it } from 'vitest'
import { run } from '@/lib/shell'

describe('run', () => {
  it('without `full`, still keeps only a short tail - the default is right for a short log or an error message', async () => {
    const marker = 'FIRST-LINE-MARKER'
    const padding = 'x'.repeat(30_000)
    const { code, stdout } = await run('node', ['-e', `process.stdout.write(${JSON.stringify(marker)} + "\\n" + ${JSON.stringify(padding)})`])
    expect(code).toBe(0)
    expect(stdout).not.toContain(marker) // the real bug: the earliest line is exactly what goes missing
    expect(stdout.length).toBe(20_000)
  })

  it('`full: true` keeps everything well past the old 20_000-char cap, first line included - the real batched docker inspect crossed that at five test projects alone', async () => {
    const marker = 'FIRST-LINE-MARKER'
    const padding = 'x'.repeat(30_000)
    const { code, stdout } = await run('node', ['-e', `process.stdout.write(${JSON.stringify(marker)} + "\\n" + ${JSON.stringify(padding)})`], { full: true })
    expect(code).toBe(0)
    expect(stdout).toContain(marker)
    expect(stdout.length).toBeGreaterThan(30_000)
  })

  it('`full: true` fails outright, rather than silently returning a partial result, once output passes the generous hard limit', async () => {
    // A 34MB write, well past the 32MB limit - built from repeated chunks, not one huge literal.
    const { code, stdout, stderr } = await run(
      'node',
      ['-e', 'const c = Buffer.alloc(1024 * 1024, 120); for (let i = 0; i < 34; i++) process.stdout.write(c)'],
      { full: true }
    )
    expect(code).not.toBe(0)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/exceeded.*without finishing/)
  }, 15_000)
})
