import { useId } from 'react'

export function BrandMark({ size = 30 }: { size?: number }) {
  const id = useId().replace(/:/g, '')
  return (
    <svg width={size} height={size} viewBox="6 9.5 52 52" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="8" y1="0" x2="56" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3B7BFF" />
          <stop offset=".3" stopColor="#22C7C9" />
          <stop offset=".52" stopColor="#4FD66B" />
          <stop offset=".74" stopColor="#FFC23D" />
          <stop offset="1" stopColor="#FF5A4F" />
        </linearGradient>
      </defs>
      <g fill="none" stroke={`url(#${id})`} strokeWidth="7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 48V13L32 30L52 13V48C52 54 43 58 32 58S12 54 12 48" />
        <path d="M12 34C12 40 21 44 32 44S52 40 52 34" />
      </g>
    </svg>
  )
}
