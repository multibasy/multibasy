import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { prisma } from '@/lib/db'
import { parentDomainOf } from '@/lib/parent-domain'
import { getTraefikDynamicPath } from '@/lib/paths'

/** Does a router definition (file or container label) name this host? */
export const namesHost = (text: string, host: string): boolean =>
  [...text.matchAll(/Host(?:SNI)?\(([^)]*)\)/g)].some((rule) =>
    rule[1].split(',').some((part) => part.replace(/[`"'\\\s]/g, '').toLowerCase() === host)
  )

/** Names the platform keeps for itself wherever projects and the panel live. */
export const RESERVED_HOST_LABELS = ['api', 'db', 'www', 'admin', 'mail', 'studio', 'panel', 'multibasy', 'auth', 'multibasy-system', 'multibasy-system-studio']

/** The panel, its other names, and reserved names beside them or on the project domain. */
export function platformKeeps(host: string, env: Record<string, string | undefined> = process.env): boolean {
  const panel = env.AUTH_URL ?? env.NEXTAUTH_URL
  const own = [panel ? new URL(panel).hostname : '', ...(env.PANEL_ALIASES ?? '').split(',')]
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
  if (own.includes(host)) return true
  const domains = [env.SMBT_PROJECT_DOMAIN?.trim().toLowerCase(), ...own.map((name) => parentDomainOf(name)?.slice(1))]
  const dot = host.indexOf('.')
  return RESERVED_HOST_LABELS.includes(host.slice(0, dot)) && domains.includes(host.slice(dot + 1))
}

/**
 * Is this hostname already somebody's? The router in front is shared with the panel, the other
 * projects and whatever else runs on the host, so a project may only add a name nothing else claims.
 */
export async function hostInUse(host: string, own: { id: string; slug: string }): Promise<boolean> {
  if (platformKeeps(host)) return true

  const taken = await prisma.project.findFirst({
    where: {
      id: { not: own.id },
      OR: [
        { domain: host },
        { studioDomain: host },
        { envVars: { some: { key: { in: ['GW_API_HOST', 'GW_STUDIO_HOST', 'PB_HOST'] }, value: host } } },
      ],
    },
    select: { id: true },
  })
  if (taken) return true

  const dir = getTraefikDynamicPath()
  for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
    if (entry === `${own.slug}.yml` || !/\.ya?ml$/i.test(entry)) continue
    if (namesHost(await fs.readFile(path.join(dir, entry), 'utf8').catch(() => ''), host)) return true
  }

  // Apps routed by container labels. If they cannot be read, nothing new is claimed.
  const { stdout } = await promisify(execFile)('docker', ['ps', '-a', '--format', '{{.Labels}}'], {
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  return namesHost(stdout, host)
}

/** The first of `name`, `name-2`, `name-3`… that no existing project's address starts with. */
export function freeName(name: string, existingSlugs: string[]): string {
  const taken = new Set(existingSlugs.map((slug) => slug.replace(/-\d+$/, '')))
  // A name ending in a number would lose it to the address rule, so compare what is left.
  const shown = (candidate: string) => `${candidate}-0`.replace(/-\d+$/, '')
  let candidate = name
  for (let n = 2; taken.has(shown(candidate)); n++) candidate = `${name}-${n}`
  return candidate
}

/**
 * A project name whose address nothing else has: not another project's, not reserved, not anybody's
 * custom domain or router. Without a project domain there is no address to clash on.
 */
export async function freeAddressName(wanted: string, existingSlugs: string[], env = process.env): Promise<string> {
  const panel = env.AUTH_URL ?? env.NEXTAUTH_URL
  const domain = env.SMBT_PROJECT_DOMAIN?.trim().toLowerCase() || (panel && parentDomainOf(new URL(panel).hostname)?.slice(1))
  const used = [...existingSlugs]
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const name = freeName(wanted, used)
    if (!domain || !(await hostInUse(`${name}.${domain}`, { id: '', slug: '' }))) return name
    used.push(`${name}-0`)
  }
  throw new Error(`No free address for "${wanted}"; choose another name`)
}
