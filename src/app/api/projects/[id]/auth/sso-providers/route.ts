import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requireProjectPermission } from '@/lib/access'
import { AuthAdminError } from '@/lib/auth-admin'
import { addSsoProvider, listSsoProviders, removeSsoProvider } from '@/lib/sso-providers'

interface RouteContext {
  params: Promise<{ id: string }>
}

const fail = (error: unknown) => {
  if (error instanceof AuthAdminError) return NextResponse.json({ error: error.message }, { status: error.status })
  console.error('SSO providers:', error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

export async function GET(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireProjectPermission(request, id, 'env:read')
  if (auth.response) return auth.response
  try {
    return NextResponse.json(await listSsoProviders(id))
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

export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const body = await request.json().catch(() => null)
  return write(request, id, 'project.sso_provider_add', () => addSsoProvider(id, body), 201)
}

export async function DELETE(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const providerId = request.nextUrl.searchParams.get('provider') ?? ''
  return write(request, id, 'project.sso_provider_remove', () => removeSsoProvider(id, providerId))
}
