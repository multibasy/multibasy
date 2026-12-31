/**
 * On the Supabase image `drop policy if exists` and `drop trigger if exists` run by `postgres` fail when
 * the table is not there (supautils looks it up first), where they should do nothing. `pg_restore
 * --clean` writes one for every policy and trigger, so each is wrapped to do nothing in that case.
 */

const TAG = '$smbt_drop$'

/** Where the statement that starts at `from` ends: its first `;` outside quoted names and strings. */
function statementEnd(script: string, from: number): number {
  let quote = ''
  for (let i = from; i < script.length; i++) {
    const c = script[i]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === ';') return i + 1
  }
  return -1
}

/**
 * Only the head of the script is read: pg_restore writes its settings and then every drop before the
 * first thing it creates, so no data and no function body is ever looked at.
 */
export function guardTableDrops(script: string): string {
  const skipped = /(?:\s+|--[^\n]*\n|\\restrict [^\n]*\n)*/y
  let out = ''
  let done = 0
  let at = 0
  for (;;) {
    skipped.lastIndex = at
    skipped.exec(script)
    const start = skipped.lastIndex || at
    if (!/^(SET |SELECT pg_catalog\.set_config\(|DROP |ALTER [A-Z ]+ IF EXISTS )/.test(script.slice(start, start + 80))) break
    const end = statementEnd(script, start)
    if (end < 0) break
    const statement = script.slice(start, end)
    if (/^DROP (POLICY|TRIGGER|RULE) IF EXISTS /.test(statement)) {
      if (statement.includes(TAG)) throw new Error('A name in this backup cannot be restored')
      out += `${script.slice(done, start)}do ${TAG} begin\n${statement}\nexception when undefined_table or invalid_schema_name then null;\nend ${TAG};`
      done = end
    }
    at = end
  }
  return out + script.slice(done)
}
