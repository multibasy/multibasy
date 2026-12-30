import { connection } from 'next/server'
import { privacyUrl } from '@/lib/privacy'

/** Where this panel's code is. A plain link: nothing is loaded from elsewhere and nothing is counted. */
export async function SourceLink() {
  // Read on each request: pages built ahead of time would keep the value of the build.
  await connection()
  const privacy = privacyUrl()
  return (
    <footer className="py-4 text-center text-xs text-muted-foreground">
      <a href="https://github.com/multibasy/multibasy" target="_blank" rel="noopener noreferrer" className="hover:underline">
        MultiBasy, open source
      </a>
      {privacy && (
        <>
          <span aria-hidden="true"> · </span>
          <a href={privacy} target="_blank" rel="noopener noreferrer" className="hover:underline">
            Privacy
          </a>
        </>
      )}
    </footer>
  )
}
