import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requireProjectPermission } from '@/lib/access'
import { SettingsRolledBack } from '@/lib/settings-apply'
import { ThirdPartyError, addIssuer, listIssuers, removeIssuer } from '@/lib/third-party-auth'

interface RouteContext {
  params: Promise<{ id: string }>
}

const fail = (error: unknown) => {
  if (error instanceof ThirdPartyError) return NextResponse.json({ error: error.message }, { status: error.status })
  if (error instanceof SettingsRolledBack) return NextResponse.json({ error: error.message }, { status: 422 })
  console.error('Third-party auth:', error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

export async function GET(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const auth = await requireProjectPermission(request, id, 'env:read')
  if (auth.response) return auth.response
  try {
    return NextResponse.json({ issuers: await listIssuers(id) })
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
  return write(request, id, 'project.issuer_add', async () => addIssuer(id, body), 201)
}

export async function DELETE(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const issuer = request.nextUrl.searchParams.get('issuer') ?? ''
  return write(request, id, 'project.issuer_remove', () => removeIssuer(id, issuer))
}
