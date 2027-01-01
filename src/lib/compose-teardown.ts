/**
 * What `compose down` left of a project, removed by label and named when it stays. No compose
 * file is involved, so a missing or broken one changes nothing.
 */
export type Docker = (args: string[]) => Promise<string>

const ids = (out: string) => out.split('\n').map((line) => line.trim()).filter(Boolean)

/** @returns the containers still there. Throws when docker does not answer: unknown is not none. */
export async function removeContainers(slug: string, dockerDir: string, docker: Docker): Promise<string[]> {
  const filters = [`label=com.docker.compose.project=${slug}`, `label=com.docker.compose.project.working_dir=${dockerDir}`]
  const left = async () => {
    const found = await Promise.all(filters.map(async (filter) => ids(await docker(['ps', '--all', '--quiet', '--filter', filter]))))
    return [...new Set(found.flat())]
  }

  const containers = await left()
  if (containers.length === 0) return []
  await docker(['rm', '--force', '--volumes', ...containers]).catch(() => '')
  const still = await left()
  if (still.length > 0) return still

  // Only after an unfinished `down`: its volumes and networks are still there too.
  for (const kind of ['volume', 'network']) {
    const found = ids(await docker([kind, 'ls', '--quiet', '--filter', filters[0]]).catch(() => ''))
    if (found.length > 0) await docker([kind, 'rm', ...found]).catch(() => '')
  }
  return []
}
