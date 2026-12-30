import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requirePanelOwner } from '@/lib/access'
import { DEFAULT_RETENTION_RULES, readRetention, validRetention, writeRetention } from '@/lib/retention'

export const dynamic = 'force-dynamic'

/** How long finished records are kept. Panel owner only. */
export async function GET(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  // A stored value nobody can read is shown as such, so that it can be saved over.
  return NextResponse.json(await readRetention().catch(() => ({ ...DEFAULT_RETENTION_RULES, unreadable: true })))
}

export async function PUT(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const rules = validRetention(await request.json().catch(() => null))
  if (!rules) return NextResponse.json({ error: 'Days from 0 to 3650 and months from 0 to 120; 0 keeps everything.' }, { status: 400 })
  await writeRetention(rules)
  await recordAudit({
    action: 'panel.retention_set',
    actorId: auth.session.user.id,
    actorEmail: auth.session.user.email,
    targetType: 'panel',
    metadata: { ...rules },
  })
  return NextResponse.json({ ok: true })
}
