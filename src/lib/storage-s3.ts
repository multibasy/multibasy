import { randomBytes } from 'node:crypto'

/** The storage service's own default, and Cloud's on its free plan. */
export const DEFAULT_FILE_SIZE_LIMIT = 50 * 1024 * 1024
/** S3 clients sign with a region; upstream's self-hosted stack uses this one. */
export const DEFAULT_S3_REGION = 'stub'
export const MAX_FILE_SIZE_MB = 50 * 1024

export function newS3Keys() {
  return {
    S3_PROTOCOL_ACCESS_KEY_ID: randomBytes(16).toString('hex'),
    S3_PROTOCOL_ACCESS_KEY_SECRET: randomBytes(32).toString('hex'),
  }
}

export function hasStorageService(compose: string): boolean {
  return /^  storage:[ \t]*$/m.test(compose)
}

/**
 * Makes a project's storage service read the upload limit from `.env`, and checks that it reads the
 * S3 keys from there. Throws when the compose file is from a core too old to have them.
 */
export function enableStorageSettings(compose: string): string {
  if (!hasStorageService(compose)) throw new Error('This project does not run Storage')
  if (!/S3_PROTOCOL_ACCESS_KEY_ID:.*\$\{S3_PROTOCOL_ACCESS_KEY_ID/.test(compose)) {
    throw new Error("This project's compose file does not pass S3 keys to Storage")
  }
  return compose.replace(/^([ \t]*FILE_SIZE_LIMIT:[ \t]*)["']?\d+["']?[ \t]*$/m, '$1${FILE_SIZE_LIMIT:-52428800}')
}
