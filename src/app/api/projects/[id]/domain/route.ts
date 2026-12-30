import { NextRequest, NextResponse } from 'next/server'

import { requireProjectPermission } from '@/lib/access'
import { getSession, unauthorized } from '@/lib/api-auth'
import { can, engineOf } from '@/lib/engines'
import { withProjectLock } from '@/lib/project-lock'
import { apiTokenErrorResponse, requirePlatformAccess } from '@/lib/api-tokens'
import { prisma } from '@/lib/db'
import { publicUrlEntries } from '@/lib/project-domain'
import { applyRouting } from '@/lib/project-routing'
import { applySettings } from '@/lib/settings-apply'
import { hostInUse } from '@/lib/host-claims'
import {
  getCertificateInfo,
  verifyDomain,
  type CertificateInfo,
  type DomainCheck,
} from '@/lib/traefik'

export const dynamic = 'force-dynamic'

interface RouteContext {
  params: Promise<{ id: string }>
}

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i

function normalize(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase().replace(/\.$/, '')
  return trimmed === '' ? null : trimmed
}

/**
 * A custom domain is reachable by the project's own members (the panel's session) and by a
 * platform token, matching the other project routes an operator or agent drives.
 */
async function authorize(request: NextRequest, projectId: string, permission: 'project:read' | 'project:update') {
  const session = await getSession(request)
  if (session) {
    const auth = await requireProjectPermission(request, projectId, permission)
    if (auth.response) return { response: auth.response as NextResponse }
    return { actor: { id: auth.session.user.id, email: auth.session.user.email ?? '' } }
  }
  try {
    const platform = await requirePlatformAccess(request, 'admin')
    return { actor: { id: platform.userId, email: platform.email } }
  } catch (error) {
    return { response: apiTokenErrorResponse(error) as NextResponse }
  }
}

async function loadProject(id: string) {
  return prisma.project.findFirst({
    where: { OR: [{ id }, { slug: id }] },
    include: { envVars: true },
  })
}

function envMap(project: { envVars: Array<{ key: string; value: string }> }) {
  return Object.fromEntries(project.envVars.map((env) => [env.key, env.value]))
}

async function describeDomain(domain: string | null): Promise<{
  status: DomainCheck['status']
  check: DomainCheck | null
  certificate: CertificateInfo | null
}> {
  if (!domain) return { status: 'none', check: null, certificate: null }
  const check = await verifyDomain(domain)
  // Only ask for a certificate once the name points here; otherwise every pending domain would
  // pay a four-second handshake timeout on every page load.
  const certificate = check.status === 'verified' ? await getCertificateInfo(domain) : null
  return { status: check.status, check, certificate }
}

/**
 * A verified domain becomes the project's public address (sign-in callbacks, e-mail links, Studio's
 * snippets); without one it is the generated host again. The generated host keeps answering.
 */
async function applyPublicUrl(project: {
  id: string
  slug: string
  domain: string | null
  domainVerified: boolean
  envVars: Array<{ key: string; value: string }>
}): Promise<void> {
  const env = envMap(project)
  const host = project.domain && project.domainVerified ? project.domain : env.GW_API_HOST
  if (!host) return
  const entries = publicUrlEntries(env, `https://${host}`)
  if (Object.keys(entries).length === 0) return
  await applySettings(project.id, project.slug, entries, ['auth', 'storage', 'functions', 'studio'], (compose) => compose)
}

/** Make the proxy, and for database stacks the services themselves, follow the stored domains. */
async function publish(project: NonNullable<Awaited<ReturnType<typeof loadProject>>>, publicAddressChanged: boolean): Promise<void> {
  if (!can(project, 'sql')) {
    await withProjectLock(project.id, () => engineOf(project).domainChanged(project))
    return
  }
  await applyRouting(project)
  if (publicAddressChanged) await applyPublicUrl(project)
}

/**
 * GET /api/projects/[id]/domain
 *
 * Reports the configured domains with their live state: `pending` (DNS has not propagated),
 * `failed` (it resolves elsewhere), `verified`, plus the certificate actually served on 443 and the
 * records to create. The stored boolean is refreshed when the live check disagrees with it.
 */
export async function GET(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await authorize(request, id, 'project:read')
  if (auth.response) return auth.response

  const project = await loadProject(id)
  if (!project) return NextResponse.json({ error: 'Project not found' }, { status: 404 })

  const api = await describeDomain(project.domain)
  const studio = await describeDomain(project.studioDomain)

  const verified = api.status === 'verified'
  const studioVerified = studio.status === 'verified'
  if (verified !== project.domainVerified || studioVerified !== project.studioDomainVerified) {
    await prisma.project.update({
      where: { id: project.id },
      data: { domainVerified: verified, studioDomainVerified: studioVerified },
    })
  }

  const expected = api.check?.expected ?? []
  return NextResponse.json({
    domain: project.domain,
    status: api.status,
    verified,
    studioDomain: project.studioDomain,
    studioStatus: studio.status,
    studioVerified,
    dns: {
      expected,
      // An A record to the platform's address, or a CNAME to the platform's base domain.
      a: expected.map((address) => ({ type: 'A', name: project.domain, value: address })),
      cname: api.check?.expected.length
        ? [{ type: 'CNAME', name: project.domain, value: new URL(process.env.AUTH_URL ?? 'https://localhost').hostname }]
        : [],
      resolved: api.check?.addresses ?? [],
    },
    certificate: api.certificate,
    studioCertificate: studio.certificate,
  })
}

/**
 * PUT /api/projects/[id]/domain
 * Set, replace or clear the custom domains. DNS is checked now, and the result decides whether the
 * domain reports pending or verified; routing is re-derived either way, so the only thing left to
 * do when DNS propagates is to reload this endpoint.
 */
export async function PUT(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await authorize(request, id, 'project:update')
  if (auth.response) return auth.response

  try {
    const body = (await request.json().catch(() => ({}))) as {
      domain?: unknown
      studioDomain?: unknown
    }
    const domain = body.domain === undefined ? undefined : normalize(body.domain)
    const studioDomain = body.studioDomain === undefined ? undefined : normalize(body.studioDomain)

    if (domain === undefined && studioDomain === undefined) {
      return NextResponse.json({ error: 'Send domain and/or studioDomain' }, { status: 400 })
    }
    for (const value of [domain, studioDomain]) {
      if (value && !DOMAIN.test(value)) {
        return NextResponse.json({ error: `Invalid domain: ${value}` }, { status: 400 })
      }
    }

    const project = await loadProject(id)
    if (!project) return NextResponse.json({ error: 'Project not found' }, { status: 404 })
    if (studioDomain && !can(project, 'studio')) {
      return NextResponse.json({ error: 'This kind of project has no separate Studio domain' }, { status: 400 })
    }

    // Checked and written under the lock new project names are taken under, so no name is claimed twice.
    const claimed = await withProjectLock('new-project', async () => {
      if (domain) {
        const taken = await prisma.project.findFirst({ where: { domain, id: { not: project.id } } })
        if (taken) return NextResponse.json({ error: 'API domain is already in use' }, { status: 409 })
      }
      if (studioDomain) {
        const taken = await prisma.project.findFirst({
          where: { studioDomain, id: { not: project.id } },
        })
        if (taken) return NextResponse.json({ error: 'Studio domain is already in use' }, { status: 409 })
      }

      for (const value of [domain, studioDomain]) {
        if (value && (await hostInUse(value, project))) {
          return NextResponse.json({ error: `${value} is already in use` }, { status: 409 })
        }
      }

      const apiCheck = domain ? await verifyDomain(domain) : null
      const studioCheck = studioDomain ? await verifyDomain(studioDomain) : null

      return { apiCheck, studioCheck, updated: await prisma.project.update({
        where: { id: project.id },
        data: {
          ...(domain !== undefined
            ? { domain, domainVerified: apiCheck?.status === 'verified' }
            : {}),
          ...(studioDomain !== undefined
            ? { studioDomain, studioDomainVerified: studioCheck?.status === 'verified' }
            : {}),
        },
        include: { envVars: true },
      }) }
    })
    if (claimed instanceof NextResponse) return claimed
    const { apiCheck, studioCheck, updated } = claimed

    await publish(updated, domain !== undefined)

    const messages: string[] = []
    if (domain) {
      messages.push(
        apiCheck?.status === 'verified'
          ? 'API domain verified.'
          : `API domain saved; DNS is ${apiCheck?.status === 'failed' ? 'pointing elsewhere' : 'not visible yet'}.`
      )
    }
    if (studioDomain) {
      messages.push(
        studioCheck?.status === 'verified'
          ? 'Studio domain verified.'
          : `Studio domain saved; DNS is ${studioCheck?.status === 'failed' ? 'pointing elsewhere' : 'not visible yet'}.`
      )
    }
    if (domain === null) messages.push('API domain cleared.')
    if (studioDomain === null) messages.push('Studio domain cleared.')

    const certificate = domain && apiCheck?.status === 'verified' ? await getCertificateInfo(domain) : null

    return NextResponse.json({
      success: true,
      domain: updated.domain,
      status: domain ? (apiCheck?.status ?? 'pending') : 'none',
      verified: updated.domainVerified,
      studioDomain: updated.studioDomain,
      studioStatus: studioDomain ? (studioCheck?.status ?? 'pending') : 'none',
      studioVerified: updated.studioDomainVerified,
      addresses: apiCheck?.addresses ?? [],
      expected: apiCheck?.expected ?? [],
      certificate,
      message: messages.join(' '),
    })
  } catch (error) {
    console.error('Set domain error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Could not save the domain' },
      { status: 500 }
    )
  }
}

/**
 * DELETE /api/projects/[id]/domain — remove both domains and their routers.
 */
export async function DELETE(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await authorize(request, id, 'project:update')
  if (auth.response) return auth.response

  try {
    const project = await loadProject(id)
    if (!project) return NextResponse.json({ error: 'Project not found' }, { status: 404 })

    const updated = await prisma.project.update({
      where: { id: project.id },
      data: { domain: null, domainVerified: false, studioDomain: null, studioDomainVerified: false },
      include: { envVars: true },
    })
    await publish(updated, true)

    return NextResponse.json({ success: true, domain: null, studioDomain: null })
  } catch (error) {
    console.error('Remove domain error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Could not remove the domain' },
      { status: 500 }
    )
  }
}
