/** The restore script runs compose on the restored project's own file and name, whatever its .env says. */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

describe.skipIf(process.platform !== 'linux')('restoring one project from the vault', () => {
  it('names the compose file and project itself', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'))
    const source = path.join(base, 'restored/data/projects/own-1/docker')
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, '.env'), 'COMPOSE_FILE=elsewhere.yml\n')
    fs.writeFileSync(path.join(source, 'docker-compose.yml'), 'name: own-1\n')
    // A `docker` that only records what compose would be given.
    const bin = path.join(base, 'bin')
    fs.mkdirSync(bin)
    fs.writeFileSync(
      path.join(bin, 'docker'),
      '#!/bin/sh\n[ "$1" = compose ] && echo "$COMPOSE_FILE|$COMPOSE_PROJECT_NAME|$*" >>"$SEEN"\n[ "$1 $4" = "compose config" ] && echo db\nexit 0\n',
      { mode: 0o755 }
    )
    const target = path.join(base, 'projects/own-1')
    const seen = path.join(base, 'seen')
    execFileSync('sh', [path.join(__dirname, '../scripts/vault-restore-project.sh'), path.join(base, 'restored'), 'own-1', target], {
      env: { PATH: `${bin}:${process.env.PATH}`, SEEN: seen } as unknown as NodeJS.ProcessEnv,
    })

    const calls = fs.readFileSync(seen, 'utf8').trim().split('\n')
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(call.startsWith(`${target}/docker/docker-compose.yml|own-1|`)).toBe(true)
    fs.rmSync(base, { recursive: true, force: true })
  })
})
