/** Running a command without a shell, with its output optionally streamed to an owner-only file. */
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'

import { dockerClientEnv } from './compose-env'

export function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdoutFile?: string } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Docker and compose fill `${NAME}` in project files from this: never the panel's own settings.
    const env = options.env ?? (command === 'docker' ? dockerClientEnv(process.env) : process.env)
    const child = spawn(command, args, { env })
    let stdout = ''
    let stderr = ''
    let written: Promise<void> = Promise.resolve()
    if (options.stdoutFile) {
      const file = createWriteStream(options.stdoutFile, { mode: 0o600 })
      written = new Promise((done, fail) => {
        file.on('finish', () => done())
        file.on('error', fail)
      })
      child.stdout.pipe(file)
    } else {
      // Found by a real bug, not a guess: `docker inspect` over every container on more than a
      // handful of networks in one call (auto-sleep-runtime.ts's batched foreign-container check)
      // passed 28KB on a five-project VM - well past the old 20_000 cap, which silently dropped the
      // *earliest* lines (`docker ps -a` lists the newest container first, so the one most likely to
      // be cut was the very one the check needed). Callers here only ever run a bounded command
      // (`docker logs` already caps itself with `--tail`), so there is no real output this should
      // still be guarding against at 20_000 that it would not also guard against here.
      child.stdout.on('data', (chunk) => (stdout = (stdout + chunk).slice(-2_000_000)))
    }
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4_000)))
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: error.message }))
    child.on('close', (code) => {
      written.then(
        () => resolve({ code: code ?? -1, stdout, stderr }),
        (error: Error) => resolve({ code: -1, stdout, stderr: error.message })
      )
    })
  })
}

export async function must(
  what: string,
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdoutFile?: string } = {}
): Promise<string> {
  const result = await run(command, args, options)
  if (result.code !== 0) throw new Error(`${what} failed: ${result.stderr.slice(-500)}`)
  return result.stdout
}
