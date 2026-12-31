import { describe, expect, it } from 'vitest'
import { guardTableDrops } from '@/lib/restore-script'

const head = "--\n-- PostgreSQL database dump\n--\n\n\\restrict k3y\n\nSET statement_timeout = 0;\nSELECT pg_catalog.set_config('search_path', '', false);\n\n"

describe('guardTableDrops', () => {
  it('wraps a policy drop, whatever its names hold', () => {
    const drop = 'DROP POLICY IF EXISTS "a;\n\\! x" ON public."t;t";'
    const out = guardTableDrops(`${head}${drop}\nDROP TABLE IF EXISTS public."t;t";\n`)
    expect(out).toContain(`do $smbt_drop$ begin\n${drop}\nexception when undefined_table or invalid_schema_name then null;\nend $smbt_drop$;\nDROP TABLE`)
  })

  it('leaves everything from the first created object on untouched', () => {
    const body = "\n--\n-- Name: f(); Type: FUNCTION\n--\n\nCREATE FUNCTION public.f() RETURNS void AS $$\nDROP POLICY IF EXISTS p ON public.t;\n$$;\n"
    expect(guardTableDrops(head + body)).toBe(head + body)
  })

  it('refuses a name that would end the wrapper', () => {
    expect(() => guardTableDrops(`${head}DROP POLICY IF EXISTS "$smbt_drop$" ON public.t;\n`)).toThrow()
  })
})
