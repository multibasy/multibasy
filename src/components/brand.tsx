import Link from 'next/link'

export function BrandMark({ className = 'h-6 w-6' }: { className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element -- a small local SVG; nothing to optimize
  return <img src="/logo/multibasy-mark.svg" alt="" className={className} />
}

export function BrandLogo({ label = 'MultiBasy' }: { label?: string }) {
  return (
    <Link href="/" className="flex items-center gap-2">
      <BrandMark />
      <span className="text-[15px] font-semibold tracking-tight text-foreground">{label}</span>
    </Link>
  )
}
