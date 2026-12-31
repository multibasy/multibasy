/** Running a command without a shell, with its output optionally streamed to an owner-only file. */
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'

import { dockerClientEnv } from './compose-env'

// Found by a real bug, not a guess: the batched foreign-container check (auto-sleep-runtime.ts) ran
// `docker inspect` over every container on a pass's own networks in one call, and at five small
// test projects that was already 28KB - past the old blanket 20_000-char tail cap every caller here
// used to get, which silently dropped the *earliest* lines. `docker ps -a` lists the newest
// container first, so the one container that check exists to catch - freshly attached, so always
// near the front - was exactly the one most likely to go missing, with nothing anywhere saying so.
//
// The 20_000 tail is still right for the common case here: an error message or a short log, where
// only the end matters and a caller can afford to lose the beginning silently. `full: true` is for a
// caller that cannot - a list or a dump where every line matters and no one line is expected to
// matter more than another. It never truncates: past FULL_OUTPUT_LIMIT bytes the call fails outright
// (clear stderr, non-zero code) rather than return a partial result that looks complete. Every
// caller of `full: true` already turns a failed call into "unknown", never "quiet" - the same rule
// as an unreachable one.
const FULL_OUTPUT_LIMIT = 32 * 1024 * 1024

export function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdoutFile?: string; full?: boolean } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Docker and compose fill `${NAME}` in project files from this: never the panel's own settings.
    const env = options.env ?? (command === 'docker' ? dockerClientEnv(process.env) : process.env)
    const child = spawn(command, args, { env })
    let stdout = ''
    let stderr = ''
    let overLimit = false
    let written: Promise<void> = Promise.resolve()
    if (options.stdoutFile) {
      const file = createWriteStream(options.stdoutFile, { mode: 0o600 })
      written = new Promise((done, fail) => {
        file.on('finish', () => done())
        file.on('error', fail)
      })
      child.stdout.pipe(file)
    } else if (options.full) {
      child.stdout.on('data', (chunk) => {
        if (overLimit) return
        stdout += chunk
        if (stdout.length > FULL_OUTPUT_LIMIT) {
          overLimit = true
          stdout = ''
          child.kill('SIGKILL')
        }
      })
    } else {
      child.stdout.on('data', (chunk) => (stdout = (stdout + chunk).slice(-20_000)))
    }
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4_000)))
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: error.message }))
    child.on('close', (code) => {
      if (overLimit) {
        resolve({ code: -1, stdout: '', stderr: `output exceeded ${FULL_OUTPUT_LIMIT} bytes without finishing - refusing to return a partial result` })
        return
      }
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
