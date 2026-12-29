#!/usr/bin/env node
// The pinned version catalogue. `node versions.mjs add <version>` records a release's checksum;
// `node versions.mjs build [version]` builds its image (every catalogued version by default).
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(new URL('./versions.json', import.meta.url))
export const HOST = 'https://ganigeorgiev.com/meta/pocketbase/pocketbase/download'
export const catalogue = () => JSON.parse(readFileSync(file, 'utf8'))
export const imageFor = (version) => `multibasy-pocketbase:${version}`

export function checksumFrom(checksums, version) {
  const name = `pocketbase_${version}_linux_amd64.zip`
  const line = checksums.split('\n').map((l) => l.trim().split(/\s+/)).find((l) => l[1] === name)
  if (!line || !/^[0-9a-f]{64}$/.test(line[0])) throw new Error(`no checksum for ${name}`)
  return line[0]
}

async function main([command, version]) {
  const list = catalogue()
  if (command === 'add') {
    if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('usage: add <x.y.z>')
    const res = await fetch(`${HOST}/v${version}/checksums.txt`)
    if (!res.ok) throw new Error(`checksums for ${version}: HTTP ${res.status}`)
    list.versions[version] = { sha256: checksumFrom(await res.text(), version) }
    writeFileSync(file, JSON.stringify(list, null, 2) + '\n')
  } else if (command === 'build') {
    for (const v of version ? [version] : Object.keys(list.versions)) {
      const entry = list.versions[v]
      if (!entry) throw new Error(`${v} is not in the catalogue`)
      execFileSync('docker', ['build', '-t', imageFor(v), '--build-arg', `PB_VERSION=${v}`,
        '--build-arg', `PB_SHA256=${entry.sha256}`, fileURLToPath(new URL('./image', import.meta.url))], { stdio: 'inherit' })
    }
  } else throw new Error('usage: add <x.y.z> | build [x.y.z]')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1) })
}
