import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requirePanelOwner } from '@/lib/access'
import { NO_ROOM_TEXT, notSeparated } from '@/lib/network-room'
import { MAX_FLOOR_GB, freeDiskGb, freeMemoryGb, readCapacityFloors, writeCapacityFloors } from '@/lib/server-capacity'

export const dynamic = 'force-dynamic'

/** How much memory and disk must stay free for a database to be created or woken. Panel owner only. */
export async function GET(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const [floors, memory, disk] = await Promise.all([readCapacityFloors(), freeMemoryGb(), freeDiskGb()])
  return NextResponse.json({ ...floors, freeMemoryGb: memory, freeDiskGb: disk, notSeparated: notSeparated(), networkHelp: NO_ROOM_TEXT })
}

export async function PUT(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const body = await request.json().catch(() => ({}))
  const next = { memoryFloorGb: body.memoryFloorGb, diskFloorGb: body.diskFloorGb }
  if (Object.values(next).some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > MAX_FLOOR_GB)) {
    return NextResponse.json({ error: 'Choose two numbers of GiB, 0 or more.' }, { status: 400 })
  }
  await writeCapacityFloors(next)
  await recordAudit({ action: 'panel.capacity_set', actorId: auth.session.user.id, actorEmail: auth.session.user.email, targetType: 'panel', metadata: next })
  return NextResponse.json({ ok: true })
}
