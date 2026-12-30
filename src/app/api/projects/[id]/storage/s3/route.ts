import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requireProjectPermission } from '@/lib/access'
import { StorageS3Error, readStorageS3, removeS3Keys, replaceS3Keys, setFileSizeLimit } from '@/lib/storage-s3-settings'

interface RouteContext {
  params: Promise<{ id: string }>
}

const fail = (error: unknown) => {
  if (error instanceof StorageS3Error) return NextResponse.json({ error: error.message }, { status: error.status })
  console.error('Storage S3:', error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

/** GET: endpoint, region, upload limit and key pair; the secret is masked unless `?reveal=1`. */
export async function GET(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  const reveal = request.nextUrl.searchParams.get('reveal') === '1'
  const auth = await requireProjectPermission(request, id, reveal ? 'env:write' : 'env:read')
  if (auth.response) return auth.response
  try {
    return NextResponse.json(await readStorageS3(id, reveal))
  } catch (error) {
    return fail(error)
  }
}

async function write(request: NextRequest, id: string, action: string, run: () => Promise<unknown>) {
  const auth = await requireProjectPermission(request, id, 'project:deploy')
  if (auth.response) return auth.response
  try {
    const state = await run()
    await recordAudit({
      action,
      organizationId: auth.project.organizationId,
      actorId: auth.session.user.id,
      actorEmail: auth.session.user.email,
      targetType: 'project',
      targetId: id,
    })
    return NextResponse.json(state)
  } catch (error) {
    return fail(error)
  }
}

/** POST makes a new S3 key pair; the storage service restarts. */
export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  return write(request, id, 'project.s3_keys_replace', () => replaceS3Keys(id))
}

/** DELETE removes the key pair. */
export async function DELETE(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  return write(request, id, 'project.s3_keys_remove', () => removeS3Keys(id))
}

/** PUT `{ "fileSizeLimitMb": 500 }` sets the largest upload. */
export async function PUT(request: NextRequest, { params }: RouteContext) {
  const { id } = await params
  // A body of `null` is valid JSON: it has no limit in it, like any other bad body.
  const body = await request.json().catch(() => null)
  const fileSizeLimitMb = (body as { fileSizeLimitMb?: unknown } | null)?.fileSizeLimitMb
  return write(request, id, 'project.upload_limit_set', () => setFileSizeLimit(id, fileSizeLimitMb))
}
