/**
 * The one way to a path below a folder that a container can write, or that was filled from outside.
 * Whatever is in it is not trusted: a link there could lead a read, write or delete of the panel
 * anywhere the panel can go. So no part of the path may be a link, and missing folders are made one
 * at a time.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

export class UnsafePathError extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message)
    this.name = 'UnsafePathError'
  }
}

export const lstatOrNull = (file: string) =>
  fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  })

/** `root` itself is where the folder is mounted, which a container cannot replace from inside. */
export async function pathBelow(root: string, relative: string, options: { folders?: boolean } = {}): Promise<string> {
  const parts = relative.split('/').filter(Boolean)
  let at = root
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) {
      if (parts[i] === '..' || parts[i] === '.') throw new UnsafePathError(`"${relative.slice(0, 80)}" is not a path inside the folder`, 400)
      at = path.join(at, parts[i])
    }
    let found = await lstatOrNull(at)
    // `folders`: every part before the last is a folder that may be made.
    if (!found && options.folders && i < parts.length - 1) {
      await fs.mkdir(at, { recursive: i < 0 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      found = await lstatOrNull(at)
    }
    if (found?.isSymbolicLink()) {
      throw new UnsafePathError(`"${path.relative(root, at) || path.basename(root)}" is a link. Links are not followed here; remove it first.`)
    }
  }
  return at
}
