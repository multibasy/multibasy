import { Link } from 'react-router-dom'
import { BrandMark } from './BrandMark'

export function Logo({ to = '/' }: { to?: string }) {
  return (
    <Link to={to} className="inline-flex items-center gap-2.5" aria-label="MultiBasy home">
      <BrandMark />
      <span className="font-display text-[1.2rem] font-extrabold leading-none tracking-tight text-ink">
        MultiBasy
      </span>
    </Link>
  )
}
