/**
 * Who may create extensions in a project's database: `postgres` and the platform's own logins.
 *
 * supautils installs the extensions it calls privileged for any role that asks, and among them are
 * ones that open connections. The check goes in front of the image's global before-create script,
 * which lives in the database's configuration volume, so nothing is restarted. It asks for the login
 * (`session_user`): the script itself can run with raised rights.
 *
 * To undo, delete the lines between the two marker comments from that file.
 */
import { execFile } from 'node:child_process'

import { tenantContainerName } from './gateway'

const SCRIPT = '/etc/postgresql-custom/extension-custom-scripts/before-create.sql'
const BEGIN = '-- extension guard: begin'

export const GUARD_SQL = `${BEGIN}
do $guard$
begin
  if session_user <> 'postgres' and session_user not like 'supabase\\_%' then
    raise exception 'only the postgres role may create extensions in this project'
      using errcode = 'insufficient_privilege';
  end if;
end
$guard$;
-- extension guard: end
`

// The guard comes on stdin. The file keeps its owner and mode: it is rewritten, not replaced.
const WRITE = `set -e
f=${SCRIPT}
[ -d "$(dirname "$f")" ] || exit 0
grep -qF -- '${BEGIN}' "$f" 2>/dev/null && exit 0
t=$(mktemp)
cat - > "$t"
[ ! -f "$f" ] || cat "$f" >> "$t"
cat "$t" > "$f"
chmod 644 "$f"
rm -f "$t"`

export function ensureExtensionGuard(slug: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['exec', '-i', '-u', '0', tenantContainerName(slug, 'db'), 'sh', '-c', WRITE], { timeout: 30_000 }, (error) =>
      error ? reject(error) : resolve(),
    )
    child.stdin?.end(GUARD_SQL)
  })
}

/** For the places that bring a database up: a project without the guard is reported, not stopped. */
export async function guardExtensions(slug: string): Promise<void> {
  await ensureExtensionGuard(slug).catch((error) =>
    console.error(`[extensions] ${slug}: the guard was not written: ${error instanceof Error ? error.message : error}`),
  )
}
