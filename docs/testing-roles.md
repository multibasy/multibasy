# Testing roles by hand

`scripts/test-accounts.sh` makes one account for each role, so that "who can do what" can be tried
in the browser. It runs on the server, inside the running panel.

## Make and remove the accounts

On the server, keep `test-accounts.sh`, `test-accounts.cjs` and the `bcryptjs` package (from
`node_modules/bcryptjs`) in one folder, then:

```bash
./test-accounts.sh            # make the accounts, or give existing ones new passwords
./test-accounts.sh --remove   # delete them again
```

- Addresses, passwords and the invitation link are written to
  `~/.secure-upload/multibasy/test-accounts.json`, readable by you only. Passwords are never printed.
- All addresses are on the reserved domain `.example`. No mail can reach them, so "forgot password"
  cannot be tried with these accounts.
- Running it again makes no second copy. It sets new passwords, a new invitation link, and puts the
  memberships and states back as listed below.
- It stops, changing nothing, if one of its addresses or organization names is already in use by
  something it did not make.
- `--remove` deletes only what the script made, including an account that was registered through its
  invitation. It refuses while a test organization has a project.

`super-admin` is a second owner of the whole panel. Run `--remove` when you have finished testing.

## Who can do what

Platform roles (the account itself):

| | platform owner (`super-admin`) | platform admin (`platform-admin`) | everybody else |
|---|---|---|---|
| System view `/admin`: all accounts, organizations, projects | yes | yes | no |
| Approve, decline, disable accounts; who may register | yes | no | no |
| Panel domain (Settings) | yes | no | no |
| Server check, live server usage, shared pooler on/off | yes | no | no |
| Start a backup run for all projects | yes | no | no |
| Upgrade a project's containers, set up the Supabase core | yes | no | no |

Organization roles. A platform role gives no membership: what somebody can do inside an organization
in the panel comes from the organization role.

| | viewer | developer | admin | owner | custom "Backups only" |
|---|---|---|---|---|---|
| See the organization, its projects and backups | yes | yes | yes | yes | yes |
| See members and roles; usage and audit log | yes | yes | yes | yes | no |
| Open Studio (it runs any SQL) | no | yes | yes | yes | no |
| Deploy and restart; SQL; read and edit keys and variables | no | yes | yes | yes | no |
| Create and restore backups | no | yes | yes | yes | yes |
| Delete backups | no | no | yes | yes | yes |
| Create, change and delete projects | no | no | yes | yes | no |
| Invite, change and remove members; custom roles; organization settings | no | no | yes | yes | no |
| Delete or hand over the organization | no | no | no | yes | no |

## What to try

| Sign in as | Try | Expected |
|---|---|---|
| `super-admin@multibasy-test.example` | open `/admin` | all accounts and the registration settings |
| `platform-admin@multibasy-test.example` | open `/admin` | the lists, without registration settings |
| `owner@test-one.example` | create a project in Test One; open Members | works; sees only Test One |
| `admin@test-one.example` | invite somebody; try to delete the organization | invite works; deleting is refused |
| `developer@test-one.example` | deploy and back up that project; try to delete it | the first two work; deleting is refused |
| `viewer@test-one.example` | open the project; try to deploy or back up | can look; deploying, backing up and Studio are refused |
| `backups@test-one.example` | back up the project; try to see members or keys | backup works; the rest refused |
| `owner@test-two.example` | look for Test One or its project | not visible, also by its address |
| `both@multibasy-test.example` | compare Test One and Test Two | looks only in One, manages Two |
| `nobody@multibasy-test.example` | sign in | no organization and no project |
| `waiting@multibasy-test.example` | sign in | the waiting page, nothing else |
| `disabled@multibasy-test.example` | sign in | refused |
| the invitation link in the file | open `registerLink`, choose a password | a developer in Test One |

A platform owner or admin who is not a member does not get an organization's projects on the
organization pages. The system view lists them, and platform administration routes accept them.
