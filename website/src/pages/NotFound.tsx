import { Link } from 'react-router-dom'

export function NotFound() {
  return (
    <div className="shell flex min-h-[60vh] flex-col items-center justify-center py-24 text-center">
      <p className="font-display text-6xl font-extrabold text-ink">404</p>
      <p className="mt-4 text-xl text-muted">That page does not exist.</p>
      <Link to="/" className="btn btn-primary mt-6">
        Back to MultiBasy
      </Link>
    </div>
  )
}
