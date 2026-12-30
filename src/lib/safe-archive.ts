/**
 * Unpack a `tar.gz` that a person may have written into a folder that containers can write.
 * Neither side is trusted:
 *  - the listing is read first: only files and folders, no climbing names, a limit on number and size;
 *  - it is unpacked by an unprivileged user into a new folder no container sees;
 *  - owner and mode are set by us;
 *  - files are moved into place one by one, with no link anywhere on the way.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'

import { pathBelow } from './safe-path'

export const ARCHIVE_LIMITS = {
  entries: Number(process.env.RESTORE_MAX_ENTRIES) || 2_000_000,
  bytes: Number(process.env.RESTORE_MAX_BYTES) || 100 * 1024 ** 3,
}
const NOBODY = 65534

export class ArchiveRefused extends Error {
  constructor(reason: string) {
    super(`${reason} Nothing was changed.`)
    this.name = 'ArchiveRefused'
  }
}

/** As root, tar runs as nobody. It enters `cwd` before it gives up its rights. */
const unprivileged = () => (process.getuid?.() === 0 ? { uid: NOBODY, gid: NOBODY } : {})

async function tar(args: string[], file: string, cwd: string, line?: (text: string) => void): Promise<void> {
  const archive = await fs.open(file, 'r')
  try {
    const child = spawn('tar', args, { cwd, stdio: [archive.fd, line ? 'pipe' : 'ignore', 'pipe'], env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }, ...unprivileged() })
    let stderr = ''
    child.stderr!.on('data', (chunk) => (stderr = (stderr + chunk).slice(-400)))
    const closed = new Promise<number | null>((resolve, reject) => child.on('error', reject).on('close', resolve))
    closed.catch(() => undefined)
    if (line) {
      try {
        for await (const text of createInterface({ input: child.stdout! })) line(text)
      } catch (error) {
        child.kill('SIGKILL')
        throw error
      }
    }
    if ((await closed) !== 0) throw new ArchiveRefused(`Not a readable archive: ${stderr.trim()}`)
  } finally {
    await archive.close()
  }
}

/** `-rw-r--r-- 0/0 12 2026-12-30 10:00 name`: the type, the size, the name. */
const LISTED = /^(.)\S+ +\d+\/\d+ +(\d+) +\S+ +\S+ (.*)$/

export async function checkArchive(file: string, limits = ARCHIVE_LIMITS): Promise<void> {
  let entries = 0
  let bytes = 0
  await tar(['--numeric-owner', '-tvzf', '-'], file, path.dirname(file), (text) => {
    const found = LISTED.exec(text)
    if (!found || (found[1] !== '-' && found[1] !== 'd')) {
      throw new ArchiveRefused('This archive holds links or special files; a storage backup holds only files and folders.')
    }
    const name = found[3]
    if (name.startsWith('/') || name.split('/').includes('..')) throw new ArchiveRefused('This archive holds names that leave its folder.')
    if (++entries > limits.entries || (bytes += Number(found[2])) > limits.bytes) {
      throw new ArchiveRefused(`This archive is larger than ${limits.entries} entries or ${limits.bytes} bytes once unpacked (RESTORE_MAX_ENTRIES, RESTORE_MAX_BYTES).`)
    }
  })
}

interface Entry {
  relative: string
  folder: boolean
}

/** Every file and folder below `root`, folders before their contents, with owner and mode set. */
async function takeOver(root: string, owner: { uid: number; gid: number }, inside = ''): Promise<Entry[]> {
  const out: Entry[] = []
  for (const entry of await fs.readdir(path.join(root, inside), { withFileTypes: true })) {
    const relative = inside ? `${inside}/${entry.name}` : entry.name
    const full = path.join(root, relative)
    const found = await fs.lstat(full)
    if (!found.isDirectory() && !(found.isFile() && found.nlink === 1)) throw new ArchiveRefused('This archive holds links or special files.')
    if (process.getuid?.() === 0) await fs.lchown(full, owner.uid, owner.gid)
    await fs.chmod(full, found.isDirectory() ? 0o755 : 0o644)
    if (found.isDirectory()) out.push({ relative, folder: true }, ...(await takeOver(root, owner, relative)))
    else out.push({ relative, folder: false })
  }
  return out
}

export async function unpackInto(
  file: string,
  destination: string,
  options: {
    /** A folder on the same disk that no container has mounted. */
    workIn: string
    tarArgs?: string[]
    /** Rearrange what was unpacked before it is moved, inside the new folder. */
    prepare?: (folder: string) => Promise<void>
    limits?: typeof ARCHIVE_LIMITS
  }
): Promise<void> {
  await checkArchive(file, options.limits)
  const staging = await fs.mkdtemp(path.join(options.workIn, '.restore-'))
  try {
    if (process.getuid?.() === 0) await fs.chown(staging, NOBODY, NOBODY)
    await tar([...(options.tarArgs ?? []), '--no-same-owner', '--no-same-permissions', '-xzf', '-'], file, staging)
    const owner = await fs.stat(destination)
    if (process.getuid?.() === 0) await fs.chown(staging, 0, 0)
    await takeOver(staging, owner)
    await options.prepare?.(staging)
    const entries = await takeOver(staging, owner)

    // Everything is checked before the first file moves.
    for (const entry of entries) await pathBelow(destination, entry.relative)
    for (const entry of entries) {
      if (entry.folder) {
        // Naming something below it makes the folder itself.
        await pathBelow(destination, `${entry.relative}/x`, { folders: true })
        continue
      }
      const from = path.join(staging, entry.relative)
      const to = await pathBelow(destination, entry.relative, { folders: true })
      await fs.rename(from, to).catch(async (error: NodeJS.ErrnoException) => {
        // The destination on a disk of its own: `mv` copies, extended attributes included.
        if (error.code !== 'EXDEV') throw error
        await new Promise<void>((resolve, reject) =>
          spawn('mv', ['-f', '-T', from, to]).on('error', reject).on('close', (code) => (code === 0 ? resolve() : reject(new Error('A file could not be moved into place'))))
        )
      })
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}
