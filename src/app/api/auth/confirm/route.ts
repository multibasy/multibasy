import { NextRequest, NextResponse } from 'next/server'

import { confirmEmailSignup } from '@/lib/signup'

export async function POST(request: NextRequest) {
  const { token, password } = await request.json().catch(() => ({}))
  if (typeof token !== 'string' || typeof password !== 'string' || !(await confirmEmailSignup(token, password))) {
    return NextResponse.json({ error: 'That link has expired, or the password does not match it.' }, { status: 400 })
  }
  return NextResponse.json({ ok: true })
}
