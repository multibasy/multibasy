import type { Plugin } from 'vite'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, extname, posix, resolve } from 'node:path'

const VIRTUAL_ID = 'virtual:multibasy-docs'
const RESOLVED_ID = '\0virtual:multibasy-docs'
const SITE_URL = 'https://multibasy.github.io'
const REPO_URL = 'https://github.com/multibasy/multibasy'

type Source = { slug: string; group: string; file: string }
type Page = {
  slug: string
  group: string
  title: string
  description: string
  content: string
  rawPath: string
}

const GROUPS = [
  { id: 'start', label: 'Start', items: ['overview', 'self-hosting', 'local-development', 'authentication'] },
  { id: 'supabase', label: 'Supabase engine', items: ['supabase-engine'] },
  { id: 'pocketbase', label: 'PocketBase engine', items: ['pocketbase-engine'] },
  { id: 'backups', label: 'Backups and moving', items: ['backups', 'move'] },
  { id: 'agents', label: 'For agents', items: ['agent-access'] },
  { id: 'reference', label: 'Reference', items: ['adding-an-engine', 'parity-gap', 'contributing', 'security'] },
]

const SOURCES: Source[] = [
  { slug: 'overview', group: 'start', file: 'README.md' },
  { slug: 'self-hosting', group: 'start', file: 'docs/SELF-HOSTING.md' },
  { slug: 'local-development', group: 'start', file: 'docs/local-development.md' },
  { slug: 'authentication', group: 'start', file: 'docs/authentication.md' },
  { slug: 'supabase-engine', group: 'supabase', file: 'docs/supabase-engine.md' },
  { slug: 'pocketbase-engine', group: 'pocketbase', file: 'docs/pocketbase-engine.md' },
  { slug: 'backups', group: 'backups', file: 'docs/backups.md' },
  { slug: 'move', group: 'backups', file: 'docs/move.md' },
  { slug: 'agent-access', group: 'agents', file: 'docs/agent-access.md' },
  { slug: 'adding-an-engine', group: 'reference', file: 'docs/adding-an-engine.md' },
  { slug: 'parity-gap', group: 'reference', file: 'docs/parity-gap.md' },
  { slug: 'contributing', group: 'reference', file: 'CONTRIBUTING.md' },
  { slug: 'security', group: 'reference', file: 'SECURITY.md' },
]

const SLUG_BY_FILE = new Map(SOURCES.map((s) => [s.file, s.slug]))

function isExternal(target: string): boolean {
  return /^(https?:|mailto:|tel:|#|data:)/i.test(target)
}

function resolvePath(fromFile: string, target: string): string {
  return posix.normalize(posix.join(posix.dirname(fromFile), target))
}

function isInternalOnly(path: string): boolean {
  return (
    path.startsWith('specs/') ||
    path.startsWith('docs/plans/') ||
    path.startsWith('docs/adr/') ||
    path.startsWith('docs/reference/') ||
    /^docs\/(TESTING\.md|e2e-human-guide\.md|project-birth\.md)$/.test(path)
  )
}

function repoUrl(path: string): string {
  const isDir = !extname(path) && !['LICENSE', 'NOTICE'].includes(basename(path))
  return `${REPO_URL}/${isDir ? 'tree' : 'blob'}/main/${path}`
}

function rewriteImage(fromFile: string, target: string): string {
  if (isExternal(target)) return target
  const path = resolvePath(fromFile, target.replace(/^<|>$/g, ''))
  if (path.startsWith('docs/images/')) return `/docs/images/${basename(path)}`
  if (path.startsWith('assets/logo/') || path.startsWith('public/logo/')) return `/logo/${basename(path)}`
  return target
}

function rewriteLink(fromFile: string, target: string): string | null {
  const cleaned = target.replace(/^<|>$/g, '')
  if (isExternal(cleaned)) return cleaned
  const [pathPart, hash = ''] = cleaned.split('#')
  if (pathPart === '') return hash ? `#${hash}` : cleaned
  const path = resolvePath(fromFile, pathPart)
  const suffix = hash ? `#${hash}` : ''
  const slug = SLUG_BY_FILE.get(path)
  if (slug) return `/docs/${slug}${suffix}`
  if (path.startsWith('docs/images/')) return `/docs/images/${basename(path)}`
  if (path.startsWith('assets/logo/') || path.startsWith('public/logo/')) return `/logo/${basename(path)}`
  if (isInternalOnly(path)) return null
  return repoUrl(path) + suffix
}

function rewriteMarkdown(sourceFile: string, original: string): string {
  let out = original.replace(/\u2014/g, '-')

  if (sourceFile === 'README.md') {
    out = out.replace(/<p align="center"><img src="([^"]+)" alt="([^"]*)"[^>]*><\/p>/g, '![$2]($1)')
    out = out.replace(/<h1 align="center">([^<]+)<\/h1>/g, '# $1')
    out = out.replace(/<p align="center">([\s\S]*?)<\/p>/g, (_m, inner: string) =>
      inner.replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '[$2]($1)'),
    )
  }

  // Drawn on the home page; the site has no Mermaid renderer.
  out = out.replace(/```mermaid\n[\s\S]*?```/g, 'See the drawing under [How it works](https://multibasy.github.io/#how-it-works).')

  if (sourceFile === 'docs/authentication.md') {
    out = out.replace(/\n\(\[specs\/017\]\(\.\.\/specs\/017-panel-sign-in\/spec\.md\)\)\./g, '.')
  }
  if (sourceFile === 'docs/parity-gap.md') {
    out = out.replace(
      /, see \[move\.md\]\(move\.md\) and\n`specs\/014-switch-readiness\/spec\.md` section 6\./g,
      ', see [move.md](move.md).',
    )
    out = out.replace(/ \(`docs\/project-birth\.md` §9\)/g, '')
    out = out.replace(/ \(spec \d+\)/g, '')
  }

  // Broken upstream references are shown as text, and the PocketBase manual lives at its current address.
  out = out.replace(/\[#(\d+)\]\(https:\/\/github\.com\/multibasy\/multibasy\/issues\/\d+\)/g, '#$1')
  out = out.replace(/https:\/\/ganigeorgiev\.com\/docs/g, 'https://pocketbase.io/docs/')

  // Markdown images and links: ![alt](target) and [label](target).
  out = out.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_whole, bang: string, label: string, target: string) => {
    if (bang === '!') return `![${label}](${rewriteImage(sourceFile, target)})`
    const next = rewriteLink(sourceFile, target)
    if (next === null) return ''
    return `[${label}](${next})`
  })

  // A removed link can leave empty parentheses behind.
  out = out.replace(/\(\s*\)/g, '')
  return out
}

function titleOf(markdown: string, fallback: string): string {
  const m = /^#\s+(.+)$/m.exec(markdown)
  if (!m) return fallback
  return m[1]
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`_]/g, '')
    .trim()
}

function descriptionOf(markdown: string, title: string): string {
  const lines = markdown.split('\n')
  const parts: string[] = []
  let inCode = false
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('```')) { inCode = !inCode; continue }
    if (inCode) continue
    if (!line) { if (parts.length > 0) break; continue }
    if (line.startsWith('#') || line.startsWith('|') || line.startsWith('![') || line.startsWith('>')) continue
    if (line === title) continue
    parts.push(line)
    if (parts.join(' ').length > 180) break
  }
  const text = parts
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= 180) return text
  return `${text.slice(0, 177).replace(/\s+\S*$/, '')}...`
}

function build(repoRoot: string) {
  const pages: Page[] = SOURCES.map((source) => {
    const raw = readFileSync(resolve(repoRoot, source.file), 'utf8')
    const content = rewriteMarkdown(source.file, raw)
    const title = source.slug === 'overview' ? 'Overview' : titleOf(content, source.slug)
    const description = descriptionOf(content, titleOf(content, source.slug))
    return {
      slug: source.slug,
      group: source.group,
      title,
      description,
      content,
      rawPath: `/docs/raw/${source.slug}.md`,
    }
  })

  const images: Record<string, string> = {}
  const imagesDir = resolve(repoRoot, 'docs/images')
  if (existsSync(imagesDir)) {
    for (const name of readdirSync(imagesDir)) {
      if (/\.(png|jpg|jpeg|webp|svg)$/i.test(name)) images[`docs/images/${name}`] = resolve(imagesDir, name)
    }
  }

  const llms = [
    '# MultiBasy',
    '',
    '> A self-hosted panel that makes Supabase and PocketBase projects on your own server.',
    '',
    'MultiBasy is an independent project made by WebBoxes (https://webboxes.ai), MIT licensed.',
    '',
    '## Docs',
    ...pages.map((p) => `- [${p.title}](${SITE_URL}/docs/${p.slug}): ${p.description}`),
    '',
    '## For agents',
    `- [Agent access](${SITE_URL}/docs/agent-access): API tokens and programmatic access to the panel.`,
    `- [llms.txt](${SITE_URL}/llms.txt): this index.`,
    `- Raw Markdown of each page: ${SITE_URL}/docs/raw/<slug>.md`,
    '',
    '## Raw Markdown',
    ...pages.map((p) => `- [${p.title}](${SITE_URL}/docs/raw/${p.slug}.md)`),
    '',
  ].join('\n')

  return { pages, groups: GROUPS, images, llms }
}

export function multibasyDocs(repoRoot: string): Plugin {
  let built = build(repoRoot)
  const refresh = () => { built = build(repoRoot); return built }

  return {
    name: 'multibasy-docs',
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID
      return null
    },
    load(id) {
      if (id !== RESOLVED_ID) return null
      const { pages, groups } = refresh()
      return `export const GROUPS = ${JSON.stringify(groups)}\nexport const PAGES = ${JSON.stringify(pages)}\n`
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split('?')[0] ?? ''
        const data = refresh()
        if (url === '/llms.txt' || url === '/llms.txt/') {
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end(data.llms)
          return
        }
        if (url.startsWith('/docs/raw/') && url.endsWith('.md')) {
          const slug = url.slice('/docs/raw/'.length, -3)
          const page = data.pages.find((p) => p.slug === slug)
          if (page) {
            res.setHeader('content-type', 'text/markdown; charset=utf-8')
            res.end(page.content)
            return
          }
        }
        if (url.startsWith('/docs/images/')) {
          const name = url.slice('/docs/images/'.length)
          const file = data.images[`docs/images/${name}`]
          if (file) {
            res.setHeader('content-type', name.endsWith('.png') ? 'image/png' : 'application/octet-stream')
            res.end(readFileSync(file))
            return
          }
        }
        next()
      })
    },
    generateBundle() {
      const data = refresh()
      this.emitFile({ type: 'asset', fileName: 'llms.txt', source: data.llms })
      for (const page of data.pages) {
        this.emitFile({ type: 'asset', fileName: page.rawPath.slice(1), source: `${page.content}\n` })
      }
      for (const [name, file] of Object.entries(data.images)) {
        this.emitFile({ type: 'asset', fileName: name, source: readFileSync(file) })
      }
    },
  }
}
