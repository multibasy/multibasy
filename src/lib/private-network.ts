/**
 * A project's database, and the code its owner runs, share the project's default network. Services
 * that ask a caller for no credentials do not belong there: they are on a second network of the
 * project, which the database and the functions are not on.
 *
 *   studio, imgproxy  only on the private network
 *   meta              on both (it talks to the database) and listening on its private address only
 *   storage           on both (it talks to imgproxy)
 *
 * The shared gateway joins both.
 */
import { parseServiceBlocks, splitComposeDocument } from './shared-plane'

export const PRIVATE_NETWORK = 'private'
const META_NAME = 'meta-private'

export const privateNetworkName = (slug: string) => `${slug}_${PRIVATE_NETWORK}`

/** Which networks each service is on; a service not named here stays as it is. */
const PLACES: Record<string, 'private' | 'both'> = { studio: 'private', imgproxy: 'private', meta: 'both', storage: 'both', 'api-gw': 'both' }

function networkLines(service: string, indent: string): string[] {
  const inner = `${indent}  `
  if (PLACES[service] === 'private') return [`${inner}networks: [${PRIVATE_NETWORK}]`]
  if (service !== 'meta') return [`${inner}networks: [default, ${PRIVATE_NETWORK}]`]
  return [`${inner}networks:`, `${inner}  default: {}`, `${inner}  ${PRIVATE_NETWORK}:`, `${inner}    aliases: [${META_NAME}]`]
}

/** Remove a key of a service, with everything indented under it. */
function withoutKey(lines: string[], key: string, indent: string): string[] {
  const at = lines.findIndex((line) => line.startsWith(`${indent}  ${key}:`))
  if (at < 0) return lines
  let end = at + 1
  while (end < lines.length && (lines[end].trim() === '' || lines[end].startsWith(`${indent}    `) || /^\s*#/.test(lines[end]))) end += 1
  return [...lines.slice(0, at), ...lines.slice(end)]
}

function rewriteService(name: string, block: string[]): string[] {
  const header = block.findIndex((line) => /^\s+[A-Za-z0-9._-]+:[ \t]*$/.test(line))
  const indent = block[header].match(/^\s*/)![0]
  let lines = block
  if (name === 'studio') {
    lines = lines.map((line) => line.replace(/^(\s*STUDIO_PG_META_URL:\s*).*$/, `$1http://${META_NAME}:8080`))
  }
  if (!PLACES[name]) return lines
  if (lines.some((line) => line.startsWith(`${indent}  network_mode:`))) {
    throw new Error(`The ${name} service of this compose file has a network mode of its own`)
  }
  lines = withoutKey(lines, 'networks', indent)
  const added = networkLines(name, indent)
  if (name === 'meta') {
    lines = withoutKey(lines, 'healthcheck', indent)
    lines = lines.filter((line) => !/^\s*PG_META_HOST:\s/.test(line))
    lines = lines.map((line) => line.replace(/^(\s*)environment:[ \t]*$/, `$1environment:\n$1  PG_META_HOST: ${META_NAME}`)).join('\n').split('\n')
    if (!lines.some((line) => line.trim() === `PG_META_HOST: ${META_NAME}`)) throw new Error('The meta service of this compose file has no environment block')
    // The image's own check asks localhost, where it no longer listens.
    added.push(
      `${indent}  healthcheck:`,
      `${indent}    test: ["CMD", "node", "-e", "fetch('http://${META_NAME}:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]`,
      `${indent}    interval: 5s`,
      `${indent}    timeout: 5s`,
      `${indent}    retries: 3`,
    )
  }
  const at = lines.findIndex((line) => /^\s+[A-Za-z0-9._-]+:[ \t]*$/.test(line))
  return [...lines.slice(0, at + 1), ...added, ...lines.slice(at + 1)]
}

/** The compose file with the separation in it. Applying it twice changes nothing. */
export function separateServices(compose: string): string {
  const names = parseServiceBlocks(compose).map((block) => block.name)
  if (!names.some((name) => PLACES[name])) return compose
  const document = splitComposeDocument(compose)
  const blocks = document.blocks.map((block) => rewriteService(block.name, block.lines).join('\n'))

  let trailer = document.trailer
  if (!new RegExp(`^networks:[\\s\\S]*?^\\s+${PRIVATE_NETWORK}:`, 'm').test(trailer)) {
    trailer = /^networks:[ \t]*$/m.test(trailer)
      ? trailer.replace(/^networks:[ \t]*$/m, `networks:\n  ${PRIVATE_NETWORK}: {}`)
      : `networks:\n  ${PRIVATE_NETWORK}: {}\n\n${trailer}`
  }
  return `${document.header}\n${blocks.join('\n\n')}\n\n${trailer.replace(/\n*$/, '')}\n`
}
