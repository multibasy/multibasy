import { describe, expect, it } from 'vitest'

import { decide as choose, parts, plan, thirdPartyRefusal } from '../system/migrate.mjs'

const decide = choose as unknown as (state: Record<string, unknown>) => string
const state = { inUse: false, returnAsked: false, masterSaysInUse: false, oldTables: 17 }

describe('moving the panel’s data into the master database', () => {
  it('copies only an old database that holds something and was not moved before', () => {
    expect(decide(state)).toBe('migrate')
    expect(decide({ ...state, oldTables: 0 })).toBe('fresh')
    // The marker file may be lost; the master database's own note must stop a second copy over newer data.
    expect(decide({ ...state, masterSaysInUse: true })).toBe('mark')
    expect(decide({ ...state, inUse: true })).toBe('use-master')
  })

  it('goes back only when asked, and then stays back', () => {
    expect(decide({ ...state, inUse: true, returnAsked: true })).toBe('return')
    expect(decide({ ...state, returnAsked: true })).toBe('stay-old')
    // A lost or new, empty old volume: refused, not half done.
    expect(decide({ ...state, inUse: true, returnAsked: true, oldTables: 0 })).toBe('refuse-return')
  })

  it('refuses to move forward when something would be left behind', () => {
    const old = { users: ['id', 'email'], extra: ['x'] }
    expect(() => plan(old, { users: ['id', 'email'] }, { everything: true })).toThrow('extra')
    expect(() => plan({ users: ['id', 'gone'] }, { users: ['id'] }, { everything: true })).toThrow('users.gone')
    expect(plan({ users: ['id'] }, { users: ['id', 'new'], added: ['a'] }, { everything: true })).toEqual({ users: ['id'] })
  })

  it('takes back only what the old database knows', () => {
    expect(plan({ users: ['id', 'new'], added: ['a'] }, { users: ['id'] }, { everything: false })).toEqual({ users: ['id'] })
  })

  it('reads the address the panel is given', () => {
    expect(parts('postgresql://multibasy:a%40b@master-db:5432/postgres?schema=multibasy')).toEqual({ host: 'master-db', port: '5432', user: 'multibasy', password: 'a@b', database: 'postgres', schema: 'multibasy' })
    expect(parts('postgresql://u:p@db/panel').schema).toBe('public')
  })
})

describe('going back while a project has a third-party provider', () => {
  it('is refused, naming the projects', () => {
    expect(thirdPartyRefusal([])).toBeNull()
    expect(thirdPartyRefusal(['shop'])).toContain('not going back: shop has a third-party provider')
    expect(thirdPartyRefusal(['shop', 'blog'])).toContain('shop, blog have')
  })
})
