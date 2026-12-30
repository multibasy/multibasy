import { Link, useParams } from 'react-router-dom'
import { DocsLayout } from '../components/DocsLayout'
import { PAGE_BY_SLUG } from '../lib/docs'

export function DocPage() {
  const { slug } = useParams<{ slug: string }>()
  const page = slug ? PAGE_BY_SLUG.get(slug) : undefined

  if (!page) {
    return (
      <div className="shell flex min-h-[60vh] flex-col items-center justify-center py-24 text-center">
        <p className="font-display text-6xl font-extrabold text-ink">404</p>
        <p className="mt-4 text-xl text-muted">That doc does not exist.</p>
        <Link to="/docs/introduction" className="btn btn-primary mt-6">
          Back to docs
        </Link>
      </div>
    )
  }

  return <DocsLayout slug={page.slug} />
}
