import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** The installer's own `put_back`, run with a docker that fails the way a missing container does. */
describe('install.sh put_back', () => {
  const script = readFileSync('install.sh', 'utf8')
  const putBack = script.match(/^put_back\(\) \{\n[\s\S]*?^\}$/m)?.[0]

  it('says why it stopped even when an old container cannot be started', () => {
    expect(putBack).toBeDefined()
    const run = spawnSync(
      'sh',
      ['-c', `set -eu\ndocker() { return 1; }\nfail() { echo "Error: $*" >&2; exit 1; }\n${putBack}\nfalse || put_back "the new database did not start"`],
      { encoding: 'utf8' }
    )
    expect(run.stderr).toContain('the new database did not start; the earlier installation was left as it was')
    expect(run.status).toBe(1)
  })
})
