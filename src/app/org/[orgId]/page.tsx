import { notFound, redirect } from 'next/navigation'
import { AppTopbar } from '@/components/app-topbar'
import { getSessionUser } from '@/lib/auth'
import { loadOrgAccess } from '@/lib/access'
import { prisma } from '@/lib/db'
import { displayStatus } from '@/lib/runtime-state'
import { liveStates } from '@/lib/engines/live'
import { listEngines } from '@/lib/engines'
import { pickDefaultEngine } from '@/lib/new-project-options'
import { OrgProjects } from './projects-client'

export const dynamic = 'force-dynamic'

export default async function OrgPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params
  const user = await getSessionUser()
  if (!user) redirect(`/auth/login?next=/org/${orgId}`)

  const org = await prisma.organization.findFirst({
    where: { id: orgId, OR: [{ ownerId: user.id }, { members: { some: { userId: user.id } } }] },
    include: {
      projects: { orderBy: { createdAt: 'desc' } },
      members: { select: { userId: true } },
    },
  })
  if (!org) notFound()

  const access = await loadOrgAccess(user.id, orgId)
  if (!access) notFound()

  // specs/018, item 4: a self-registered (limited) account's dialog opens on PocketBase.
  const account = await prisma.user.findUnique({ where: { id: user.id }, select: { projectLimit: true } })
  const limited = account?.projectLimit !== null && account?.projectLimit !== undefined
  const availableEngines = listEngines()
    .filter((engine) => engine.available)
    .map((engine) => ({ id: engine.id, label: engine.label, description: engine.description, database: engine.capabilities.has('sql') }))

  // The row says what the project should be; the containers say what it is (#161).
  const runtime = await liveStates(org.projects)

  return (
    <div className="min-h-screen bg-background">
      <AppTopbar
        crumbs={[
          { label: 'Organizations', href: '/organizations' },
          { label: org.name },
        ]}
        user={user}
      />
      <OrgProjects
        org={{ id: org.id, name: org.name }}
        permissions={access.permissions}
        engines={availableEngines}
        defaultEngineId={pickDefaultEngine(availableEngines, limited ? 'pocketbase' : null)}
        // The owner may or may not have a membership row: count people, not rows.
        memberCount={new Set([org.ownerId, ...org.members.map((m) => m.userId)]).size}
        initial={org.projects.map((p) => ({
          id: p.id,
          name: p.name,
          region: p.region ?? '',
          status: displayStatus(p.status, runtime?.[p.slug]),
          createdAt: p.createdAt.toISOString(),
        }))}
      />
    </div>
  )
}
