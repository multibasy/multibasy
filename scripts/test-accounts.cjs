/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS: it runs inside the panel container */
/**
 * Accounts for trying the panel by hand, one per role (docs/testing-roles.md). Runs inside the panel
 * container, started by test-accounts.sh.
 *
 * The addresses are on the reserved domain .example, so no mail can reach anybody. Passwords are
 * random and leave only through stdout, which the wrapper writes to an owner-only file; what a
 * person sees goes to stderr. Running again gives new passwords and doubles nothing. `--remove`
 * deletes what this script made, and nothing it did not make.
 */
const { createHash, randomBytes, randomUUID } = require('node:crypto')
const bcrypt = require('bcryptjs')
const { PrismaClient } = require('@prisma/client')

const prisma = new PrismaClient()
const RECORD = 'testAccounts'
const say = (line = '') => process.stderr.write(line + '\n')
const stop = (message) => Object.assign(new Error(message), { plain: true })
const secret = (bytes) => randomBytes(bytes).toString('base64url')

const ORGANIZATIONS = [
  { slug: 'test-one', name: 'Test One' },
  { slug: 'test-two', name: 'Test Two' },
]
// [address, name, users.role, {organization: role}, extra fields]
const PEOPLE = [
  ['super-admin@multibasy-test.example', 'Super Admin (test)', 'owner', {}],
  ['platform-admin@multibasy-test.example', 'Platform Admin (test)', 'admin', {}],
  ['owner@test-one.example', 'One Owner (test)', 'member', { 'test-one': 'owner' }],
  ['admin@test-one.example', 'One Admin (test)', 'member', { 'test-one': 'admin' }],
  ['developer@test-one.example', 'One Developer (test)', 'member', { 'test-one': 'developer' }],
  ['viewer@test-one.example', 'One Viewer (test)', 'member', { 'test-one': 'viewer' }],
  ['backups@test-one.example', 'One Backups Only (test)', 'member', { 'test-one': 'custom' }],
  ['owner@test-two.example', 'Two Owner (test)', 'member', { 'test-two': 'owner' }],
  ['both@multibasy-test.example', 'In Both (test)', 'member', { 'test-one': 'viewer', 'test-two': 'admin' }],
  ['nobody@multibasy-test.example', 'No Organization (test)', 'member', {}],
  ['waiting@multibasy-test.example', 'Waiting (test)', 'member', {}, { approval: 'pending' }],
  ['disabled@multibasy-test.example', 'Disabled (test)', 'member', {}, { disabled: true }],
]
const CUSTOM_ROLE = {
  name: 'Backups only',
  description: 'Sees the organization and its projects, and handles backups.',
  permissions: ['org:read', 'project:read', 'backup:read', 'backup:create', 'backup:restore', 'backup:delete'],
}
const INVITED = 'invited@test-one.example'

async function readRecord(db) {
  const row = await db.panelSettings.findUnique({ where: { key: RECORD } })
  return row ? JSON.parse(row.value) : { users: [], organizations: [] }
}

async function create() {
  // Hashed before the transaction, which would otherwise be held open for seconds.
  const passwords = {}
  const hashes = {}
  for (const [email] of PEOPLE) {
    passwords[email] = secret(18)
    hashes[email] = await bcrypt.hash(passwords[email], 12)
  }
  const token = secret(32)
  const origin = (process.env.AUTH_URL || '').replace(/\/+$/, '')

  await prisma.$transaction(async (db) => {
    const record = await readRecord(db)
    // Never take over something this script did not make.
    const taken = await db.user.findMany({ where: { email: { in: [...PEOPLE.map((p) => p[0]), INVITED] } }, select: { id: true, email: true } })
    // Whoever registered through the invitation of an earlier run is this script's too.
    const guest = record.users.length ? taken.find((u) => u.email === INVITED) : null
    const foreign = taken.filter((u) => u !== guest && !record.users.includes(u.id))
    if (foreign.length) throw stop(`These addresses already belong to accounts this script did not make: ${foreign.map((u) => u.email).join(', ')}. Nothing was changed.`)
    const slugs = await db.organization.findMany({ where: { slug: { in: ORGANIZATIONS.map((o) => o.slug) } }, select: { id: true, slug: true } })
    const others = slugs.filter((o) => !record.organizations.includes(o.id))
    if (others.length) throw stop(`Organizations this script did not make already use: ${others.map((o) => o.slug).join(', ')}. Nothing was changed.`)

    // The new invitation needs the address to be free again.
    if (guest) {
      const holds = (await db.organization.count({ where: { ownerId: guest.id } })) + (await db.project.count({ where: { ownerId: guest.id } }))
      if (holds) throw stop(`${INVITED} has made organizations or projects of its own. Run --remove first. Nothing was changed.`)
      await db.apiToken.deleteMany({ where: { createdById: guest.id } })
      await db.user.delete({ where: { id: guest.id } })
    }

    const ids = {}
    for (const [email, name, role, , extra] of PEOPLE) {
      const data = { name, role, password: hashes[email], emailVerified: new Date(), disabled: false, approval: 'approved', ...extra }
      const user = await db.user.upsert({ where: { email }, update: data, create: { email, ...data }, select: { id: true } })
      ids[email] = user.id
    }

    const organizations = {}
    for (const { slug, name } of ORGANIZATIONS) {
      const ownerId = ids[`owner@${slug}.example`]
      const organization = await db.organization.upsert({ where: { slug }, update: { name, ownerId }, create: { slug, name, ownerId }, select: { id: true } })
      organizations[slug] = organization.id
    }

    const custom = await db.customRole.upsert({
      where: { organizationId_name: { organizationId: organizations['test-one'], name: CUSTOM_ROLE.name } },
      update: { description: CUSTOM_ROLE.description, permissions: CUSTOM_ROLE.permissions },
      create: { organizationId: organizations['test-one'], ...CUSTOM_ROLE },
      select: { id: true },
    })

    // The test accounts' memberships are exactly the ones listed, whatever was tried in between.
    await db.organizationMember.deleteMany({ where: { userId: { in: Object.values(ids) } } })
    for (const [email, , , memberships] of PEOPLE) {
      for (const [slug, role] of Object.entries(memberships)) {
        await db.organizationMember.create({
          data: {
            organizationId: organizations[slug],
            userId: ids[email],
            role: role === 'custom' ? 'viewer' : role,
            customRoleId: role === 'custom' ? custom.id : null,
          },
        })
      }
    }

    await db.invitation.deleteMany({ where: { organizationId: organizations['test-one'], email: INVITED } })
    await db.invitation.create({
      data: {
        id: randomUUID(),
        organizationId: organizations['test-one'],
        email: INVITED,
        role: 'developer',
        tokenHash: createHash('sha256').update(token, 'utf8').digest('hex'),
        invitedById: ids['owner@test-one.example'],
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    })

    const value = JSON.stringify({ users: Object.values(ids), organizations: Object.values(organizations) })
    await db.panelSettings.upsert({ where: { key: RECORD }, update: { value }, create: { key: RECORD, value } })
  }, { timeout: 60000 })

  const roleOf = (role, memberships, extra) =>
    [
      role === 'member' ? null : `platform ${role}`,
      ...Object.entries(memberships).map(([slug, r]) => `${r === 'custom' ? CUSTOM_ROLE.name : r} in ${slug}`),
      extra?.approval === 'pending' ? 'waiting for approval' : null,
      extra?.disabled ? 'disabled' : null,
    ]
      .filter(Boolean)
      .join(', ') || 'no organization'

  const accounts = PEOPLE.map(([email, , role, memberships, extra]) => ({ email, password: passwords[email], role: roleOf(role, memberships, extra) }))
  const invitation = { email: INVITED, role: 'developer in test-one', link: `${origin}/invite/${token}`, registerLink: `${origin}/auth/register?invite=${token}`, validDays: 7 }
  process.stdout.write(JSON.stringify({ panel: origin, madeAt: new Date().toISOString(), accounts, invitation }, null, 2) + '\n')
  for (const account of accounts) say(`  ${account.email.padEnd(40)} ${account.role}`)
  say(`  ${INVITED.padEnd(40)} open invitation: developer in test-one`)
}

async function remove() {
  await prisma.$transaction(async (db) => {
    const record = await readRecord(db)
    if (!record.users.length) return say('  Nothing to remove: this script has made no accounts here.')
    const guest = await db.user.findUnique({ where: { email: INVITED }, select: { id: true } })
    if (guest) record.users.push(guest.id)
    // Organizations a test account made while testing go too, if nothing and nobody else is in them.
    const theirs = await db.organization.findMany({
      where: { OR: [{ id: { in: record.organizations } }, { ownerId: { in: record.users } }] },
      select: { id: true, slug: true, members: { select: { userId: true } }, _count: { select: { projects: true } } },
    })
    const withProjects = theirs.filter((o) => o._count.projects).map((o) => o.slug)
    if (withProjects.length) throw stop(`Delete the projects in these organizations first: ${withProjects.join(', ')}. Nothing was removed.`)
    const owned = await db.project.findMany({ where: { ownerId: { in: record.users } }, select: { slug: true } })
    if (owned.length) throw stop(`Test accounts still own these projects: ${owned.map((p) => p.slug).join(', ')}. Delete them first. Nothing was removed.`)
    const shared = theirs.filter((o) => !record.organizations.includes(o.id) && o.members.some((m) => !record.users.includes(m.userId)))
    if (shared.length) throw stop(`A test account owns organizations other people are in: ${shared.map((o) => o.slug).join(', ')}. Hand them over first. Nothing was removed.`)

    await db.apiToken.deleteMany({ where: { createdById: { in: record.users } } })
    await db.organization.deleteMany({ where: { id: { in: theirs.map((o) => o.id) } } })
    const gone = await db.user.deleteMany({ where: { id: { in: record.users } } })
    await db.panelSettings.delete({ where: { key: RECORD } })
    say(`  Removed ${gone.count} accounts and the organizations ${theirs.map((o) => o.slug).join(', ')}.`)
  })
}

;(process.argv.includes('--remove') ? remove() : create())
  .catch((error) => {
    // A database error can quote the values it was given; only its code is shown.
    say(error.plain ? error.message : `Failed (${error.code ?? error.name}). Nothing was changed.`)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
