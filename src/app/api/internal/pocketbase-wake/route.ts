import { createHash, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'

import { prisma } from '@/lib/db'
import { ROUTER_SECRET_SETTING } from '@/lib/engines/pocketbase/names'
import { decideWake } from '@/lib/engines/pocketbase/wake'

// Matches ROUTER_HEADER in engines/pocketbase/router/proxy.mjs. No new secret: the proxy already
// carries this one, in the same routes file it reads for everything else (specs/018).
const ROUTER_HEADER = 'x-multibasy-router'

const digest = (text: string) => createHash('sha256').update(text).digest()

/**
 * Internal only, never meant for a browser: the proxy calls this exactly once per ASLEEP
 * project's first request after it goes to sleep, single-flighted on its own side, to ask whether
 * it may wake. Takes a project's slug, answers only ok true or false — nothing about the account,
 * nothing about why, so a visitor's own 503 upstream of this never leaks more than "it is asleep".
 */
// The proxy calls this directly, container to container on the `front` network, carrying none of
// these - they only ever appear once a request has passed through Traefik (the one path that
// reaches this route's own host today, since it has no PathPrefix restriction of its own). A
// request wearing any of them did not come from the proxy, secret or not: defense in depth, so a
// leaked or guessed secret still cannot drive this from the public internet.
const GATEWAY_HEADERS = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded']

export async function POST(request: NextRequest) {
  if (GATEWAY_HEADERS.some((name) => request.headers.has(name))) {
    return NextResponse.json({ ok: false }, { status: 401 })
  }

  const given = request.headers.get(ROUTER_HEADER)
  const row = await prisma.panelSettings.findUnique({ where: { key: ROUTER_SECRET_SETTING } })
  const secret = row?.value
  if (!secret || !given || !timingSafeEqual(digest(given), digest(secret))) {
    return NextResponse.json({ ok: false }, { status: 401 })
  }

  const body = (await request.json().catch(() => null)) as { name?: string } | null
  if (!body?.name) return NextResponse.json({ ok: false }, { status: 400 })

  // "name" here is the route file's container name (see routesFile in names.ts), the project's
  // slug with its container suffix - not the slug alone.
  const slug = body.name.replace(/-pb$/, '')
  const { ok } = await decideWake(slug)
  return NextResponse.json({ ok }, { status: ok ? 200 : 503 })
}
