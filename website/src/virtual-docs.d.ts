declare module 'virtual:multibasy-docs' {
  export const GROUPS: { id: string; label: string; items: string[] }[]
  export const PAGES: {
    slug: string
    group: string
    title: string
    description: string
    content: string
    rawPath: string
  }[]
}
