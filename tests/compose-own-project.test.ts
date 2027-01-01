/**
 * Compose only ever uses the project's own file and name.
 * The part against real `docker compose` (read only: `config`) runs with COMPOSE_ENV_INTEGRATION=1.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { composeEnv } from '@/lib/compose-env'
import { removeContainers } from '@/lib/compose-teardown'
import { envFileContent, envValue, mergeEnvFile } from '@/lib/env-file'
import { isComposeName, isPlatformSet, refusedSetting } from '@/lib/env-owned'

const run = promisify(execFile)
let base: string
let dir: string
let file: string

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'own-'))
  dir = path.join(base, 'own-1700000000000', 'docker')
  file = path.join(dir, '.env')
  await fs.mkdir(dir, { recursive: true })
})
afterEach(() => fs.rm(base, { recursive: true, force: true }))

describe('the compose environment', () => {
  it('names the file and the project of the folder it runs in', async () => {
    expect(await composeEnv(dir)).toMatchObject({
      COMPOSE_FILE: path.join(dir, 'docker-compose.yml'),
      COMPOSE_PROJECT_NAME: 'own-1700000000000',
      COMPOSE_PROFILES: '',
      COMPOSE_PATH_SEPARATOR: ':',
    })
  })
})

describe('names compose or the docker client read', () => {
  it('are recognised, and the socket the template mounts is set by the platform', () => {
    for (const name of ['COMPOSE_FILE', 'COMPOSE_PROJECT_NAME', 'COMPOSE_PROFILES', 'DOCKER_HOST', 'BUILDKIT_HOST', 'BUILDX_BUILDER']) {
      expect(isComposeName(name)).toBe(true)
    }
    expect(isComposeName('DOCKER_SOCKET_LOCATION')).toBe(false)
    for (const name of ['DOCKER_SOCKET_LOCATION', 'KONG_HTTP_PORT', 'API_GW_HTTP_PORT', 'POSTGRES_PORT', 'STUDIO_PORT', 'POOLER_PROXY_PORT_TRANSACTION']) {
      expect(isPlatformSet(name)).toBe(true)
    }
  })

  it('give a message when somebody tries to set them', () => {
    expect(refusedSetting('COMPOSE_FILE', 'x', undefined)).toContain('COMPOSE_FILE')
    expect(refusedSetting('KONG_HTTP_PORT', '80', '8000')).toContain('KONG_HTTP_PORT')
    expect(refusedSetting('KONG_HTTP_PORT', '8000', '8000')).toBeNull()
    expect(refusedSetting('SITE_URL', 'https://a.example', undefined)).toBeNull()
  })
})

describe('a value the template puts into a command', () => {
  it('is a plain key', async () => {
    // The realtime service's health check is a shell command holding ${ANON_KEY}.
    expect(refusedSetting('ANON_KEY', 'a"; id; "', undefined)).toContain('ANON_KEY')
    expect(refusedSetting('ANON_KEY', '$(id)', undefined)).toContain('ANON_KEY')
    expect(refusedSetting('ANON_KEY', 'eyJh.eyJy.c2ln-_', undefined)).toBeNull()
    await expect(mergeEnvFile(file, { ANON_KEY: '`id`' })).rejects.toThrow('ANON_KEY')
  })
})

describe('writing a project .env', () => {
  it('refuses such a name and a value with a second line, and writes nothing', async () => {
    await fs.writeFile(file, 'A=1\n')
    await expect(mergeEnvFile(file, { COMPOSE_FILE: 'x.yml' })).rejects.toThrow('COMPOSE_FILE')
    await expect(mergeEnvFile(file, { A: 'x\nCOMPOSE_FILE=y' })).rejects.toThrow('line')
    await expect(mergeEnvFile(file, { 'B=1 C': 'x' })).rejects.toThrow('name')
    expect(await fs.readFile(file, 'utf8')).toBe('A=1\n')
    expect(() => envFileContent({ DOCKER_HOST: 'tcp://x' })).toThrow('DOCKER_HOST')
  })

  it('drops such a line an older file still has, however it is spelled', async () => {
    await fs.writeFile(
      file,
      'COMPOSE_PROJECT_NAME=a\nexport COMPOSE_FILE=b\n  DOCKER_HOST = c\nCOMPOSE_PROFILES: d\nDOCKER_SOCKET_LOCATION=/var/run/docker.sock\nKEEP=1\n'
    )
    await mergeEnvFile(file, { NEW: '2' })
    expect(await fs.readFile(file, 'utf8')).toBe('DOCKER_SOCKET_LOCATION=/var/run/docker.sock\nKEEP=1\n\nNEW=2\n')
  })

  it('does not let a value that begins with a quote carry more than itself', () => {
    expect(envValue('"a" COMPOSE_PROJECT_NAME=other')).toBe(`'"a" COMPOSE_PROJECT_NAME=other'`)
    expect(envValue('"a b"')).toBe('"a b"')
    expect(envValue("'a $b'")).toBe("'a $b'")
  })
})

describe('what is left of a project after `compose down`', () => {
  it('is removed by the project label and the folder, and named when it stays', async () => {
    let alive = ['aaa', 'bbb']
    const calls: string[][] = []
    const docker = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'ps') return alive.join('\n')
      if (args[0] === 'rm') alive = alive.filter((id) => id !== 'aaa')
      return ''
    }
    expect(await removeContainers('own-1700000000000', dir, docker)).toEqual(['bbb'])
    const filters = calls.filter((a) => a[0] === 'ps').map((a) => a.at(-1))
    expect(filters).toContain('label=com.docker.compose.project=own-1700000000000')
    expect(filters).toContain(`label=com.docker.compose.project.working_dir=${dir}`)
    expect(calls.find((a) => a[0] === 'rm')).toEqual(['rm', '--force', '--volumes', 'aaa', 'bbb'])
  })

  it('is unknown, and not "nothing", when docker does not answer', async () => {
    await expect(removeContainers('own', dir, async () => Promise.reject(new Error('no docker')))).rejects.toThrow('no docker')
  })
})

describe.skipIf(process.env.COMPOSE_ENV_INTEGRATION !== '1')('against real docker compose', () => {
  const compose = async (...args: string[]) =>
    JSON.parse((await run('docker', ['compose', ...args, '--format', 'json'], { cwd: dir, env: await composeEnv(dir) })).stdout)
  const own = 'name: own-1700000000000\nservices:\n  a:\n    image: busybox\n    environment:\n      V: ${V:-}\n'

  beforeEach(async () => {
    await fs.writeFile(path.join(dir, 'docker-compose.yml'), own)
    await fs.writeFile(path.join(dir, 'other.yml'), 'name: other\nservices:\n  z:\n    image: busybox\n')
  })

  it('is not steered by .env', async () => {
    for (const line of ['COMPOSE_PROJECT_NAME=other', 'export COMPOSE_FILE=other.yml', 'V="a" COMPOSE_PROJECT_NAME=other']) {
      await fs.writeFile(file, `${line}\n`)
      const config = await compose('config')
      expect([config.name, Object.keys(config.services)]).toEqual(['own-1700000000000', ['a']])
    }
  })

  it('does not take the file of a parent folder', async () => {
    await fs.writeFile(path.join(base, 'docker-compose.yml'), 'name: parent\nservices: {}\n')
    await fs.rm(path.join(dir, 'docker-compose.yml'))
    await expect(compose('config')).rejects.toThrow('docker-compose.yml')
  })

  it('reads every written value back as it was typed', async () => {
    const values = ['pa$word', 'a #b', '"a" B=c', "'open", '"open', "it's $HOME", 'ends\\', "both \\ and ' $x", "x' COMPOSE_PROJECT_NAME=other '", 'a\\"b']
    for (const value of values) {
      await fs.writeFile(file, envFileContent({ V: value }))
      const config = await compose('config')
      // `config` doubles a literal dollar sign in what it prints.
      expect([config.name, config.services.a.environment.V.replaceAll('$$', '$')]).toEqual(['own-1700000000000', value])
    }
  })
})
