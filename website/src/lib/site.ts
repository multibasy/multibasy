// Single source of truth for product identity and external links used across
// the site. Update here to change the GitHub org/repo, install URL, etc.
export const REPO_ORG = 'multibasy'
export const REPO_NAME = 'multibasy'
export const REPO = `${REPO_ORG}/${REPO_NAME}`
export const REPO_URL = `https://github.com/${REPO}`
export const LICENSE_URL = `${REPO_URL}/blob/main/LICENSE`
export const PARITY_URL = `${REPO_URL}/blob/main/docs/parity-gap.md`
export const SELF_HOSTING_URL = `${REPO_URL}/blob/main/docs/SELF-HOSTING.md`
export const README_URL = `${REPO_URL}#readme`
export const GUIDES_URL = `${REPO_URL}/tree/main/docs`
export const guideUrl = (path: string) => `${REPO_URL}/blob/main/${path}`
export const SITE_URL = 'https://multibasy.github.io'
export const WEBBOXES_URL = 'https://webboxes.ai'
// One-line installer, served by the site itself at /get (see scripts/postbuild.mjs,
// which copies the repo's install.sh into dist/get during build).
export const INSTALL_URL = `${SITE_URL}/get`
