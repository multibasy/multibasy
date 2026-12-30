# MultiBasy website

The public site for **MultiBasy**, the self-hosted platform that runs Supabase
projects for large needs and PocketBase projects for small ones from one panel.

## Stack

- **Vite 8** + **React 19** + **TypeScript**
- **Tailwind CSS v4** via `@tailwindcss/vite` (design tokens in `src/index.css`)
- **react-router-dom** for client-side routing
- **react-markdown** + **remark-gfm** for the docs
- **fuse.js** for the docs fuzzy search
- **oxlint** for linting

## Project layout

```
src/
├── lib/
│   ├── site.ts        # identity and external links (GitHub, WebBoxes, site URL)
│   ├── docs.ts        # docs content and navigation (built from docs/ Markdown)
│   └── search.ts      # fuse.js search over the docs
├── components/
│   ├── Navbar.tsx  Footer.tsx  Logo.tsx  BrandMark.tsx  ThemeToggle.tsx
│   ├── DocsLayout.tsx  SearchBox.tsx  RichText.tsx  ArchDiagram.tsx
│   └── ScrollToTop.tsx
└── pages/
    ├── Home.tsx        # landing page
    ├── Docs.tsx        # /docs -> first page redirect
    ├── DocPage.tsx     # /docs/:slug
    └── NotFound.tsx
public/
├── logo/               # mark, icons and social picture
├── screenshots/        # real panel screenshots
└── favicon.svg
```

## Developing

```bash
cd website
npm ci
npm run dev        # http://localhost:5173
```

## Building

```bash
npm run build      # type-checks, builds to dist/, writes dist/404.html
npm run lint       # oxlint
npm run preview    # serve the production build locally
```

The `build` script runs `tsc -b`, then `vite build`, then copies
`dist/index.html` to `dist/404.html` (for GitHub Pages deep links) and the
repository's `install.sh` to `dist/get`.

## Deploying to GitHub Pages

The deploy workflow lives at `.github/workflows/pages.yml` and targets
`https://multibasy.github.io` with `VITE_BASE=/`.
