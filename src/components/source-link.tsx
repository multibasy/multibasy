/** Where this panel's code is. A plain link: nothing is loaded from elsewhere and nothing is counted. */
export function SourceLink() {
  return (
    <footer className="py-4 text-center text-xs text-muted-foreground">
      <a href="https://github.com/multibasy/multibasy" target="_blank" rel="noopener noreferrer" className="hover:underline">
        MultiBasy, open source
      </a>
    </footer>
  )
}
