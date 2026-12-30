import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requireProjectPermission } from '@/lib/access'
import { OAuthAppError, createOAuthApp, deleteOAuthApp, listOAuthApps, newOAuthAppSecret } from '@/lib/oauth-apps'

interface RouteContext {
  params: Promise<{ id: string }>
}

const fail = (error: unknown) => {
  if (error instanceof OAuthAppError) return NextResponse.json({ error: error.message }, { status: error.status })
  console.error('OAuth apps:', error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

export async function GET(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireProjectPermission(request, id, 'env:read')
  if (auth.response) return auth.response
  try {
    return NextResponse.json(await listOAuthApps(id))
  } catch (error) {
    return fail(error)
  }
}

async function write<T>(request: NextRequest, id: string, action: string, run: () => Promise<T>, status = 200) {
  const auth = await requireProjectPermission(request, id, 'env:write')
  if (auth.response) return auth.response
  try {
    const result = await run()
    await recordAudit({
      action,
      organizationId: auth.project.organizationId,
      actorId: auth.session.user.id,
      actorEmail: auth.session.user.email,
      targetType: 'project',
      targetId: id,
    })
    return NextResponse.json(result ?? { ok: true }, { status })
  } catch (error) {
    return fail(error)
  }
}

/** POST registers an app; `?secret=<client id>` makes it a new secret instead. */
export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const secretFor = request.nextUrl.searchParams.get('secret')
  if (secretFor !== null) return write(request, id, 'project.oauth_app_secret', () => newOAuthAppSecret(id, secretFor))
  const body = await request.json().catch(() => null)
  return write(request, id, 'project.oauth_app_create', () => createOAuthApp(id, body), 201)
}

export async function DELETE(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const clientId = request.nextUrl.searchParams.get('client') ?? ''
  return write(request, id, 'project.oauth_app_delete', () => deleteOAuthApp(id, clientId))
}
