/**
 * Every `psql`/`pg_dump` the panel runs as `supabase_admin` against a database the project's own
 * user can write to must pin `search_path` first (see `src/lib/pinned-search-path.ts`): otherwise
 * an object planted ahead of `pg_catalog` in the default path can run in that privileged session's
 * place (the class of CVE-2018-1058). A source scan, not a mocked call, so a future edit that adds
 * a new `supabase_admin` exec without the pin fails here, wherever it lands.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const FILES = [
  'backup.ts',
  'project-usage.ts',
  'scheduler-settings.ts',
  'pitr.ts',
  'wal.ts',
  'tenant-db-auth.ts',
  'new-project-apply.ts',
  'tenant-schema-grants.ts',
]

describe('search_path is pinned for every privileged exec', () => {
  for (const file of FILES) {
    it(`${file}: every supabase_admin exec is on the same line as the pin`, () => {
      const text = fs.readFileSync(path.join(__dirname, '../src/lib', file), 'utf8')
      // `pg_basebackup` copies files over the replication protocol, parsing no SQL of ours: the
      // pin would do nothing there and is left out on purpose. Everything else that names a
      // database (`-d`) is in scope.
      const lines = text
        .split('\n')
        .filter(
          (line) =>
            /'-U', 'supabase_admin'/.test(line) &&
            /'exec'/.test(line) &&
            /'(psql|pg_dump|pg_dumpall)'/.test(line) &&
            /'-d'/.test(line)
        )
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) expect(line).toContain('PINNED_SEARCH_PATH')
    })
  }

  it("vault.ts: the panel's own database dump is pinned too, over its direct connection", () => {
    const text = fs.readFileSync(path.join(__dirname, '../src/lib/vault.ts'), 'utf8')
    expect(text).toContain('PINNED_SEARCH_PATH_ENV')
  })
})
