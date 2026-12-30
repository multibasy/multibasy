import { NextRequest, NextResponse } from 'next/server'
import { requireProjectPermission } from '@/lib/access'
import { projectAddress } from '@/lib/project-address'

/** Whether the project's own https address answers with a certificate a browser accepts. */
export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const access = await requireProjectPermission(request, id, 'project:read')
  if (access.response) return access.response
  return NextResponse.json(await projectAddress(id))
}
