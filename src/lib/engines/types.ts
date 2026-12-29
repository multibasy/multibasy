/**
 * What the platform asks of a database engine. Organizations, members, roles, domains, tokens and
 * pages belong to the platform; everything about how a project of one kind runs sits behind this.
 *
 * Rule: pages and routes ask what an engine can do (`capabilities`), and never test its name.
 */
export const ENGINE_IDS = ['supabase', 'pocketbase'] as const
export type EngineId = (typeof ENGINE_IDS)[number]

export type Capability = 'sql' | 'studio' | 'keys' | 'oauth' | 'functions' | 'realtime' | 'storage' | 'pitr' | 'cron' | 'sleep'

export type EngineStatus = 'running' | 'starting' | 'sleeping' | 'paused' | 'stopped' | 'failed'

/** The part of a project row an engine works from. Anything else it keeps, it reads itself. */
export interface EngineProject {
  id: string
  slug: string
  status: string
  engineVersion: string | null
  idleMinutes: number | null
  domain: string | null
  organizationId: string | null
  ownerId: string
}

export interface EngineVersion {
  id: string
  label: string
  default?: boolean
}

/** A value shown to the person who created or connects a project. */
export interface Detail {
  label: string
  value: string
  secret?: boolean
}

export interface CreateInput {
  name: string
  ownerId: string
  organizationId: string | null
  description?: string
  version?: string
  /** Choices only this engine's part of the create form makes. */
  options?: Record<string, unknown>
}

export interface CreateResult {
  project: { id: string; slug: string; name: string }
  /** Shown once and not stored in readable form, such as a first admin's password. */
  credentials?: Detail[]
}

export interface LogQuery {
  tail?: number
  since?: string
  search?: string
}

export interface Usage {
  cpuPercent: number | null
  memoryBytes: number | null
  diskBytes: number | null
}

export interface SettingsSection {
  id: string
  label: string
  /** The project permission needed to see it (src/lib/authz). */
  permission: string
}

/**
 * Operations throw on failure, with a message a person can act on. The caller has checked the
 * permission and, for operations that change a project, holds its lock (`withProjectLock`).
 */
export interface Engine {
  id: EngineId
  label: string
  description: string
  /** False while the engine cannot create projects yet; the create form does not offer it. */
  available: boolean
  capabilities: ReadonlySet<Capability>
  settingsSections: SettingsSection[]

  versions(): Promise<EngineVersion[]>
  create(input: CreateInput): Promise<CreateResult>
  start(project: EngineProject): Promise<void>
  stop(project: EngineProject): Promise<void>
  delete(project: EngineProject): Promise<void>
  status(project: EngineProject): Promise<EngineStatus>
  /** Takes a copy first and returns to the old version if the new one is not healthy. */
  upgrade(project: EngineProject, version: string | null): Promise<{ upgraded: boolean; rolledBack: boolean }>
  backup(project: EngineProject): Promise<{ backupId: string }>
  restore(project: EngineProject, backupId: string): Promise<void>
  logs(project: EngineProject, query: LogQuery): Promise<string[]>
  usage(project: EngineProject): Promise<Usage>
  /** Where the project's own admin interface is, or null when it has none. */
  adminUrl(project: EngineProject): Promise<string | null>
  connection(project: EngineProject): Promise<Detail[]>
  /** The project's custom domain was set or removed. */
  domainChanged(project: EngineProject): Promise<void>
  /** The platform changed a field the engine acts on, such as `idleMinutes`. */
  settingsChanged(project: EngineProject): Promise<void>
}
