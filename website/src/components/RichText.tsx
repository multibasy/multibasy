import { isValidElement, useState, type ComponentProps, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Link } from 'react-router-dom'

function textOf(node: ReactNode): string {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children)
  return ''
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

function heading(Tag: 'h2' | 'h3') {
  return function Heading({ children }: { children?: ReactNode }) {
    const id = slugify(textOf(children))
    return (
      <Tag id={id} className="group relative">
        {children}
        <a
          href={`#${id}`}
          className="ml-2 text-transparent no-underline opacity-0 transition-opacity group-hover:opacity-100 hover:text-brand-400 focus-visible:text-brand-400 focus-visible:opacity-100"
          aria-hidden="true"
        >
          #
        </a>
      </Tag>
    )
  }
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const language = isValidElement(children) ? /language-(\w+)/.exec((children.props as { className?: string }).className ?? '')?.[1] : undefined
  const label = !language || /^(sh|bash|shell|console)$/.test(language) ? 'terminal' : language
  const copy = async (el: HTMLPreElement | null | undefined) => {
    const text = el?.innerText ?? ''
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard unavailable */
    }
  }
  return (
    <div className="group relative my-5 overflow-hidden rounded-xl border border-line bg-[var(--code-bg)]">
      <div className="flex items-center justify-between border-b border-line px-4 py-2">
        <span className="text-[11px] uppercase tracking-widest text-[var(--code-dim)]">{label}</span>
        <button
          type="button"
          onClick={(e) => copy(e.currentTarget.closest('.group')?.querySelector('pre'))}
          className="text-[11px] font-medium text-[var(--code-dim)] transition-colors hover:text-[var(--code-ink)]"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto p-4 text-[0.88rem] leading-relaxed text-[var(--code-ink)]">
        {children}
      </pre>
    </div>
  )
}

function DocLink({ href, children }: { href?: string; children?: ReactNode }) {
  if (href && href.startsWith('/') && !href.startsWith('/docs/raw/') && !href.startsWith('/docs/images/') && !href.startsWith('/llms.txt')) {
    return <Link to={href}>{children}</Link>
  }
  const external = Boolean(href && href.startsWith('http'))
  return (
    <a href={href} target={external ? '_blank' : undefined} rel={external ? 'noreferrer' : undefined}>
      {children}
    </a>
  )
}

function DocImage(props: ComponentProps<'img'>) {
  const isLogo = props.alt === 'MultiBasy'
  return (
    <img
      {...props}
      className={isLogo ? 'mx-auto my-4 block h-auto w-24' : 'my-5 h-auto w-full rounded-xl border border-line'}
    />
  )
}

function DocTable({ children }: { children?: ReactNode }) {
  return (
    <div className="my-6 overflow-x-auto rounded-xl border border-line">
      <table>{children}</table>
    </div>
  )
}

const components = {
  h2: heading('h2'),
  h3: heading('h3'),
  pre: ({ children }: { children?: ReactNode }) => <CodeBlock>{children}</CodeBlock>,
  a: DocLink as never,
  img: DocImage as never,
  table: DocTable as never,
}

export function RichText({ content }: { content: string }) {
  return (
    <div className="prose-doc">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  )
}
