/**
 * The environment a project's `docker compose` runs in.
 *
 * Compose fills every `${NAME}` it finds, in the compose file and in the values of `.env` and
 * `.env.functions`, from the calling process first. Those files hold text a project's members
 * write, so anything in this environment is theirs to read: a function secret written as
 * `${NEXTAUTH_SECRET}` once arrived holding the panel's. It also booted projects on the panel's
 * database password (found live on 2026-10-09).
 *
 * So compose gets an allow list of what the docker client itself needs, and nothing else.
 */
import path from 'node:path'

const PASSED = /^(PATH|HOME|USER|TMPDIR|TZ|LANG|LC_[A-Z_]+|XDG_[A-Z_]+|DOCKER_[A-Z_]+|BUILDKIT_[A-Z_]+|COMPOSE_[A-Z_]+|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy)$/

export function dockerClientEnv(from: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(from).filter(([key]) => PASSED.test(key))) as NodeJS.ProcessEnv
}

/**
 * Use at every compose call site, with the project's `docker` folder; `null` only for a command
 * that acts on no project (`compose version`).
 *
 * Compose only ever uses the project's own file and name. It also reads settings about itself
 * from the folder's `.env`, and takes the file of a parent folder when the folder has none. A
 * value given here wins over both.
 */
export async function composeEnv(dockerDir: string | null): Promise<NodeJS.ProcessEnv> {
  const env = dockerClientEnv(process.env)
  if (dockerDir === null) return env
  return {
    ...env,
    COMPOSE_FILE: path.join(path.resolve(dockerDir), 'docker-compose.yml'),
    // The folder above `docker` is named by the project's slug, and so is its compose project.
    COMPOSE_PROJECT_NAME: path.basename(path.dirname(path.resolve(dockerDir))),
    COMPOSE_PROFILES: '',
    COMPOSE_PATH_SEPARATOR: ':',
    COMPOSE_IGNORE_ORPHANS: '0',
    COMPOSE_REMOVE_ORPHANS: '0',
  }
}
