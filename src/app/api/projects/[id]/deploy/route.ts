import { NextRequest, NextResponse } from 'next/server'
import { deployProject } from '@/lib/project'
import { recordAudit, requireProjectPermission } from '@/lib/access'
import { deployState, startDeploy } from '@/lib/deploy-jobs'
import { projectProgress } from '@/lib/project-progress'

interface RouteContext {
  params: Promise<{
    id: string
  }>
}

/** How the deploy is going: stages, percent, and the error if it failed. */
export async function GET(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireProjectPermission(request, id, 'project:read')
  if (auth.response) return auth.response

  const progress = await projectProgress(auth.project.slug)
  if (!progress) return NextResponse.json({ error: 'No such project' }, { status: 404 })
  const job = deployState(id, progress.status)
  return NextResponse.json({ ...job, ready: progress.ready && !job.running && !job.error, percent: progress.percent, stages: progress.stages })
}

export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  try {
    // `project:deploy` — a developer can deploy; a viewer cannot.
    const auth = await requireProjectPermission(request, id, 'project:deploy')
    if (auth.response) return auth.response

    const background = request.nextUrl.searchParams.get('background') === '1'
    if (background) await startDeploy(id)
    const result = background ? { success: true as const } : await deployProject(id)

    if (!result.success) {
      return NextResponse.json(
        { error: result.error },
        { status: 500 }
      )
    }

    await recordAudit({
      action: 'project.deploy',
      organizationId: auth.project.organizationId,
      actorId: auth.session.user.id,
      actorEmail: auth.session.user.email,
      targetType: 'project',
      targetId: id,
      metadata: { slug: auth.project.slug },
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Deploy project error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}
