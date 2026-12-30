import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { multibasyDocs } from './scripts/docs-plugin.ts'

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

// `base` must be `/` for a user/org `.github.io` site served at the domain
// root. Set VITE_BASE (e.g. `/repo-name/`) when deploying as a project site.
export default defineConfig({
  base: process.env.VITE_BASE || '/',
  plugins: [react(), tailwindcss(), multibasyDocs(repoRoot)],
})
