import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { postgresVersionOf } from '@/lib/v1-shapes'

describe('the database version of a project', () => {
  it('is read from the image, whatever registry it came from', () => {
    expect(postgresVersionOf('supabase/postgres:17.6.1.136\n')).toEqual({ version: '17.6.1.136', engine: '17' })
    expect(postgresVersionOf('    image: public.ecr.aws/supabase/postgres:15.8.1.085')).toEqual({ version: '15.8.1.085', engine: '15' })
    expect(postgresVersionOf('image: postgres:16-alpine')).toBeNull()
  })
})
