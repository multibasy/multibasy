import { describe, expect, it } from 'vitest'

import { can, engineOf, listEngines } from '../src/lib/engines'

describe('engines', () => {
  it('takes a project without the field as Supabase', () => {
    expect(engineOf({}).id).toBe('supabase')
    expect(engineOf({ engine: null }).id).toBe('supabase')
  })

  it('answers by capability, and offers only engines that can create', () => {
    expect(can({ engine: 'supabase' }, 'sql')).toBe(true)
    expect(can({ engine: 'pocketbase' }, 'sql')).toBe(false)
    expect(can({ engine: 'pocketbase' }, 'sleep')).toBe(true)
    expect(listEngines().filter((e) => e.available).map((e) => e.id)).toEqual(['supabase', 'pocketbase'])
  })

  it('refuses a name it does not know', () => {
    expect(() => engineOf({ engine: 'other' })).toThrow('Unknown engine')
  })
})
