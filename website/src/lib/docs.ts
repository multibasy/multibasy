import { GROUPS as RAW_GROUPS, PAGES as RAW_PAGES } from 'virtual:multibasy-docs'

export interface DocNavGroup {
  id: string
  label: string
  items: string[]
}

export interface DocPage {
  slug: string
  group: string
  title: string
  description: string
  content: string
  rawPath: string
}

export const NAV: DocNavGroup[] = RAW_GROUPS
export const PAGES: DocPage[] = RAW_PAGES
export const PAGE_BY_SLUG = new Map(PAGES.map((p) => [p.slug, p]))
export const FIRST_PAGE_SLUG = NAV[0]?.items[0] ?? 'overview'

export function groupLabel(groupId: string): string {
  return NAV.find((g) => g.id === groupId)?.label ?? groupId
}

export function docLinks(): { slug: string; title: string; group: string; groupLabel: string }[] {
  const items: { slug: string; title: string; group: string; groupLabel: string }[] = []
  for (const group of NAV) {
    for (const slug of group.items) {
      const page = PAGE_BY_SLUG.get(slug)
      if (page) items.push({ slug, title: page.title, group: page.group, groupLabel: group.label })
    }
  }
  return items
}

