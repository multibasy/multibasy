/**
 * Every way in, against a running panel with an empty database, a stand-in for Google and for mail.
 * See docs/authentication.md for how to start them.
 *
 *   PANEL=http://localhost:3111 PSQL='docker exec -i <db> psql -qAt -U postgres' node tests/signin-walk.mjs
 */
import { execSync } from 'node:child_process'
import { startStandIns } from './signin-stand-in.mjs'

const PANEL = process.env.PANEL ?? 'http://localhost:3111'
const PSQL = process.env.PSQL
const stand = startStandIns()
const sql = (query) => execSync(PSQL, { input: query }).toString().trim()

let failed = 0
function check(name, ok, detail = '') {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`)
}

function client() {
  const jar = new Map()
  async function request(path, { method = 'GET', json, form } = {}) {
    const url = new URL(path, PANEL)
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), origin: new URL(PANEL).origin }
    let body
    if (json) [headers['content-type'], body] = ['application/json', JSON.stringify(json)]
    if (form) [headers['content-type'], body] = ['application/x-www-form-urlencoded', String(new URLSearchParams(form))]
    const res = await fetch(url, { method, headers: url.href.startsWith(PANEL) ? headers : {}, body, redirect: 'manual' })
    if (url.href.startsWith(PANEL)) {
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(';')
        const at = pair.indexOf('=')
        const value = pair.slice(at + 1)
        value ? jar.set(pair.slice(0, at), value) : jar.delete(pair.slice(0, at))
      }
    }
    return res
  }
  const api = async (path, options) => {
    const res = await request(path, options)
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const session = async () => (await api('/api/auth/session')).body?.user ?? null

  /** Start at the panel, choose a person at the stand-in; returns where to finish. */
  async function startGoogle(who) {
    const { body } = await api('/api/auth/csrf')
    const start = await request('/api/auth/signin/google', { method: 'POST', form: { csrfToken: body.csrfToken, callbackUrl: `${PANEL}/organizations` } })
    const authorize = new URL(start.headers.get('location'))
    authorize.searchParams.set('who', JSON.stringify(who))
    const back = await request(authorize.href)
    return { redirectUri: authorize.searchParams.get('redirect_uri'), finish: () => request(back.headers.get('location')) }
  }
  async function google(who) {
    const step = await startGoogle(who)
    const res = await step.finish()
    return { location: res.headers.get('location') ?? '', user: await session(), redirectUri: step.redirectUri }
  }
  async function password(email, secret) {
    const { body } = await api('/api/auth/csrf')
    await request('/api/auth/callback/credentials', { method: 'POST', form: { csrfToken: body.csrfToken, email, password: secret } })
    return session()
  }
  return { api, google, startGoogle, password, session }
}

const person = (email, extra = {}) => ({ sub: `sub-${email.toLowerCase()}`, email, email_verified: true, name: email.split('@')[0], ...extra })
const row = (email) => sql(`select approval || '|' || coalesce("projectLimit"::text,'-') || '|' || (password is not null) || '|' || ("emailVerified" is not null) from users where email='${email}'`)
const count = (email) => Number(sql(`select count(*) from users where lower(email)='${email}'`))
const linkIn = (mail) => mail.replace(/=\n/g, '').replace(/=3D/g, '=').match(/\/auth\/confirm\?token=([A-Za-z0-9_-]+)/)?.[1]

const owner = client()
await owner.api('/api/auth/register', { method: 'POST', json: { email: 'owner@test.example', password: 'owner-password-1', name: 'Owner' } })
check('first account signs in', Boolean((await owner.password('owner@test.example', 'owner-password-1'))?.id))
const setMode = (mode, projectLimit = 2) => owner.api('/api/admin/registration', { method: 'PUT', json: { mode, projectLimit } })

// --- invited only (the default) ---
check('default is invited only', (await owner.api('/api/admin/registration')).body?.mode === 'invited')
let c = client()
let r = await c.google(person('stranger@test.example'))
check('invited only: a stranger is refused', !r.user && r.location.includes('invite_only') && count('stranger@test.example') === 0, r.location)
check('callback address comes from AUTH_URL', r.redirectUri === `${PANEL}/api/auth/callback/google`, r.redirectUri)
r = await client().api('/api/auth/register', { method: 'POST', json: { email: 'typed@test.example', password: 'long-enough-1' } })
check('invited only: the register form refuses a stranger', r.status === 403 && count('typed@test.example') === 0, String(r.status))
r = await client().google(person('owner@test.example'))
check('existing account signs in with Google, password kept', Boolean(r.user?.id) && row('owner@test.example').startsWith('approved|-|true'), row('owner@test.example'))
r = await client().google(person('Owner@Test.Example', { sub: 'sub-owner@test.example' }))
check('the address in other capitals is the same account', Boolean(r.user?.id) && count('owner@test.example') === 1)
r = await client().google(person('renamed@test.example', { sub: 'sub-owner@test.example' }))
check('a changed address at Google opens no second account', r.user?.email === 'owner@test.example' && count('renamed@test.example') === 0, JSON.stringify(r.user))
r = await client().google(person('owner@test.example', { sub: 'other', email_verified: false }))
check('an unverified address is refused', !r.user && r.location.includes('email_unverified'), r.location)

const org = (await owner.api('/api/organizations', { method: 'POST', json: { name: 'Owners' } })).body.organization
const invite = async (who, email) => (await who.api(`/api/organizations/${org.id}/invitations`, { method: 'POST', json: { email, role: 'developer' } })).body
const invited = await invite(owner, 'invited@test.example')
r = await client().google(person('invited@test.example'))
check('an invited person gets in with Google', Boolean(r.user?.id) && row('invited@test.example').startsWith('approved|-'), `${row('invited@test.example')} ${JSON.stringify(invited).slice(0, 80)}`)

// --- anyone, after approval ---
await setMode('approval')
const toOwner = () => stand.mails.filter((m) => /waiting for your approval/.test(m)).length
const waiting = client()
r = await waiting.google(person('wait@test.example'))
check('approval: the account exists and waits', r.user?.waiting === 'pending' && !r.user.id && row('wait@test.example').startsWith('pending'), JSON.stringify(r.user))
for (const [path, options] of [
  ['/api/organizations', {}],
  ['/api/organizations', { method: 'POST', json: { name: 'Mine' } }],
  ['/api/projects', {}],
  ['/api/projects', { method: 'POST', json: { name: 'Mine' } }],
  ['/api/account', { method: 'PATCH', json: { name: 'x' } }],
  ['/api/search?q=own', {}],
  ['/api/platform/projects', {}],
  ['/api/admin/registration', {}],
]) {
  const res = await waiting.api(path, options)
  check(`waiting account: ${options.method ?? 'GET'} ${path} refused`, res.status === 401 || res.status === 403, String(res.status))
}
r = await waiting.api('/api/studio-auth/start?slug=anything&state=x')
check('waiting account: no Studio', r.status === 307, String(r.status))
await new Promise((done) => setTimeout(done, 1500))
check('the owner gets a mail about it', toOwner() === 1, String(toOwner()))
const list = (await owner.api('/api/admin/registration')).body.waiting
const id = list.find((u) => u.email === 'wait@test.example')?.id
check('the owner sees the waiting account', Boolean(id))
await owner.api(`/api/admin/accounts/${id}`, { method: 'POST', json: { action: 'approve' } })
const orgs = (await waiting.api('/api/organizations')).body?.organizations ?? []
check('approved: signed in with an organization of their own', orgs.length === 1 && orgs[0].name === 'wait', JSON.stringify(orgs))
const ownerId = sql(`select id from users where email='owner@test.example'`)
r = await owner.api(`/api/admin/accounts/${ownerId}`, { method: 'POST', json: { action: 'decline' } })
check('a working account cannot be declined', r.status === 409, String(r.status))

const declined = client()
await declined.google(person('declined@test.example'))
const did = (await owner.api('/api/admin/registration')).body.waiting.find((u) => u.email === 'declined@test.example').id
await owner.api(`/api/admin/accounts/${did}`, { method: 'POST', json: { action: 'decline' } })
check('declined: no access', (await declined.api('/api/projects')).status === 401 && (await declined.session())?.waiting === 'declined')

await invite(owner, 'declined@test.example')
check('an invitation does not undo a decline', (await declined.api('/api/projects')).status === 401)
const later = client()
await later.google(person('later@test.example'))
await invite(owner, 'later@test.example')
check('invited while waiting: let in', (await later.api('/api/organizations')).status === 200)

r = await client().google(person('unverified@test.example', { email_verified: false }))
check('approval: an unverified address makes no account', !r.user && count('unverified@test.example') === 0, r.location)

const [one, two] = [client(), client()]
const steps = await Promise.all([one.startGoogle(person('twice@test.example')), two.startGoogle(person('twice@test.example'))])
await Promise.all(steps.map((s) => s.finish()))
check('two sign-ups at once make one account', count('twice@test.example') === 1 && Boolean((await one.session()) || (await two.session())))

sql(`update users set disabled=true where email='wait@test.example'`)
r = await client().google(person('wait@test.example'))
check('at most one such mail an hour', toOwner() === 1, String(toOwner()))
check('a disabled account stays out', !r.user?.id && (await waiting.api('/api/projects')).status === 401)

// --- address and password ---
let mails = stand.mails.length
r = await client().api('/api/auth/register', { method: 'POST', json: { email: ' Typed@Test.Example ', password: 'typed-password-1' } })
check('a typed address gets a mail, not an account that works', r.status === 202 && stand.mails.length === mails + 1 && row('typed@test.example') === 'unconfirmed|-|true|false', `${r.status} ${row('typed@test.example')}`)
check('it cannot sign in before the link', (await client().password('typed@test.example', 'typed-password-1')) === null)
const token = linkIn(stand.mails.at(-1))
r = await client().api('/api/auth/confirm', { method: 'POST', json: { token, password: 'somebody-else' } })
check('the link without the password does nothing', r.status === 400 && row('typed@test.example').startsWith('unconfirmed'))
r = await client().api('/api/auth/confirm', { method: 'POST', json: { token, password: 'typed-password-1' } })
check('link and password confirm it, then it waits', r.status === 200 && row('typed@test.example') === 'pending|-|true|true', row('typed@test.example'))
mails = stand.mails.length
r = await client().api('/api/auth/register', { method: 'POST', json: { email: 'owner@test.example', password: 'guessing-1234' } })
check('a taken address gets the same answer and no mail', r.status === 202 && stand.mails.length === mails)

// A stranger typed somebody else's address; the real person then comes with Google.
await client().api('/api/auth/register', { method: 'POST', json: { email: 'victim@test.example', password: 'attackers-password' } })
const stale = linkIn(stand.mails.at(-1))
const uid = sql(`select id from users where email='victim@test.example'`)
sql(`insert into password_reset_tokens (id,"userId","tokenHash","expiresAt") values (gen_random_uuid(),'${uid}','reset-of-the-stranger',now()+interval '1 hour')`)
sql(`insert into api_tokens (id,name,"tokenHash",prefix,"createdById") values (gen_random_uuid(),'x','token-of-the-stranger','x','${uid}')`)
r = await client().google(person('Victim@test.example'))
check('the real person takes the address over', r.user?.waiting === 'pending' && count('victim@test.example') === 1, JSON.stringify(r.user))
check('the typed password is gone', (await client().password('victim@test.example', 'attackers-password')) === null && row('victim@test.example') === 'pending|-|false|true', row('victim@test.example'))
check('so are reset links and tokens', sql(`select (select count(*) from password_reset_tokens where "userId"='${uid}') + (select count(*) from api_tokens where "createdById"='${uid}')`) === '0')
r = await client().api('/api/auth/confirm', { method: 'POST', json: { token: stale, password: 'attackers-password' } })
check('and the mailed link', r.status === 400)

// --- anyone ---
await setMode('open', 2)
const open = client()
r = await open.google(person('open@test.example'))
const mine = (await open.api('/api/organizations')).body?.organizations ?? []
check('anyone: an account and an organization at once', Boolean(r.user?.id) && mine.length === 1 && row('open@test.example').startsWith('approved|2'), row('open@test.example'))
const openId = r.user?.id
for (const n of [1, 2]) sql(`insert into projects (id,name,slug,"ownerId",status,"updatedAt") values (gen_random_uuid(),'p${n}','p${n}-open','${openId}','stopped',now())`)
r = await open.api('/api/projects', { method: 'POST', json: { name: 'third', organizationId: mine[0]?.id } })
check('the project limit holds', r.status === 403 && /2 projects/.test(r.body?.error), `${r.status} ${r.body?.error}`)
const inside = await open.api(`/api/organizations/${mine[0]?.id}/invitations`, { method: 'POST', json: { email: 'second@test.example', role: 'developer' } })
await client().google(person('second@test.example'))
check('a limited account cannot invite an unlimited one', row('second@test.example').startsWith('approved|2'), `${inside.status} ${row('second@test.example')}`)

stand.close()
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
