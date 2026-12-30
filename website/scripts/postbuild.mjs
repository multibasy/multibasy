// After the build: GitHub Pages serves files only, so every documentation page gets its own
// index.html (the app plus that page's title and description). Any other path falls back to 404.html.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const dist = resolve(process.cwd(), 'dist')
const index = readFileSync(resolve(dist, 'index.html'), 'utf8')
copyFileSync(resolve(dist, 'index.html'), resolve(dist, '404.html'))

const escape = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
const pages = [...readFileSync(resolve(dist, 'llms.txt'), 'utf8')
  .matchAll(/^- \[(.+?)\]\(https:\/\/[^/)]+\/docs\/([a-z-]+)\): (.*)$/gm)]
if (pages.length < 2) throw new Error('no documentation pages found in dist/llms.txt')

for (const [, title, slug, description] of pages) {
  const html = index
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escape(title)} - MultiBasy</title>`)
    .replace(/(<meta name="description"\s+content=")[^"]*/, (_, start) => start + escape(description))
  if (!html.includes(`<title>${escape(title)} - MultiBasy`)) throw new Error('index.html has no title to replace')
  for (const folder of slug === 'overview' ? ['docs', `docs/${slug}`] : [`docs/${slug}`]) {
    mkdirSync(resolve(dist, folder), { recursive: true })
    writeFileSync(resolve(dist, folder, 'index.html'), html)
  }
}
console.log(`404.html and ${pages.length} documentation pages written`)
