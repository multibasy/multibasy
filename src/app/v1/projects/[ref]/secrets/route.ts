import { v1 } from '@/lib/v1'
import { listSecrets, setSecrets, unsetSecrets } from '@/lib/v1-functions'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/secrets', async (actor, _request, { ref }) => listSecrets(actor, ref))

export const POST = v1<{ ref: string }>('/v1/projects/{ref}/secrets', async (actor, request, { ref }) => setSecrets(actor, ref, await request.json().catch(() => null)))

export const DELETE = v1<{ ref: string }>('/v1/projects/{ref}/secrets', async (actor, request, { ref }) => unsetSecrets(actor, ref, await request.json().catch(() => null)))
