import fs from 'node:fs/promises'
import path from 'node:path'

import { prisma } from '@/lib/db'
import { getProjectsBasePath } from '@/lib/paths'
import { isDormantOnPurpose } from '@/lib/project-status'
import { SettingsRolledBack, applySettings } from '@/lib/settings-apply'
import {
  DEFAULT_FILE_SIZE_LIMIT,
  DEFAULT_S3_REGION,
  MAX_FILE_SIZE_MB,
  enableStorageSettings,
  hasStorageService,
  newS3Keys,
} from '@/lib/storage-s3'

export class StorageS3Error extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message)
  }
}

export interface StorageS3State {
  /** Whether the project runs the storage service at all. */
  storage: boolean
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  fileSizeLimitMb: number
}

async function load(projectId: string) {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { slug: true, status: true } })
  if (!project) throw new StorageS3Error('No such project', 404)
  const rows = await prisma.projectEnvVar.findMany({ where: { projectId } })
  const env = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, string>
  const compose = await fs
    .readFile(path.join(getProjectsBasePath(), project.slug, 'docker', 'docker-compose.yml'), 'utf8')
    .catch(() => '')
  return { ...project, env, storage: hasStorageService(compose) }
}

export async function readStorageS3(projectId: string, reveal = false): Promise<StorageS3State> {
  const { env, storage } = await load(projectId)
  const secret = env.S3_PROTOCOL_ACCESS_KEY_SECRET ?? ''
  const base = (env.SUPABASE_PUBLIC_URL ?? '').replace(/\/+$/, '')
  return {
    storage,
    endpoint: base ? `${base}/storage/v1/s3` : '',
    region: env.REGION || DEFAULT_S3_REGION,
    accessKeyId: env.S3_PROTOCOL_ACCESS_KEY_ID ?? '',
    secretAccessKey: reveal || !secret ? secret : `${secret.slice(0, 6)}…`,
    fileSizeLimitMb: Math.round(Number(env.FILE_SIZE_LIMIT || DEFAULT_FILE_SIZE_LIMIT) / 1024 / 1024),
  }
}

async function apply(projectId: string, entries: Record<string, string | null>) {
  const { slug, status, storage, env } = await load(projectId)
  if (!storage) throw new StorageS3Error('This project does not run Storage. Turn it on under Services first.')
  if (isDormantOnPurpose(status)) throw new StorageS3Error('Resume the project first')
  try {
    // A project made before S3 keys has no region either, and clients cannot sign without one.
    await applySettings(projectId, slug, { REGION: env.REGION || DEFAULT_S3_REGION, ...entries }, ['storage'], enableStorageSettings)
  } catch (error) {
    if (error instanceof SettingsRolledBack) throw new StorageS3Error(error.message, 422)
    throw new StorageS3Error(error instanceof Error ? error.message : String(error))
  }
}

/** A new key pair; one that was there stops working. */
export async function replaceS3Keys(projectId: string): Promise<StorageS3State> {
  await apply(projectId, newS3Keys())
  return readStorageS3(projectId)
}

export async function removeS3Keys(projectId: string): Promise<StorageS3State> {
  await apply(projectId, { S3_PROTOCOL_ACCESS_KEY_ID: null, S3_PROTOCOL_ACCESS_KEY_SECRET: null })
  return readStorageS3(projectId)
}

export async function setFileSizeLimit(projectId: string, megabytes: unknown): Promise<StorageS3State> {
  if (typeof megabytes !== 'number' || !Number.isInteger(megabytes) || megabytes < 1 || megabytes > MAX_FILE_SIZE_MB) {
    throw new StorageS3Error(`The limit is a whole number of MB from 1 to ${MAX_FILE_SIZE_MB}`, 400)
  }
  await apply(projectId, { FILE_SIZE_LIMIT: String(megabytes * 1024 * 1024) })
  return readStorageS3(projectId)
}
