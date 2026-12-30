import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { Navbar } from './components/Navbar'
import { Footer } from './components/Footer'
import { ScrollToTop } from './components/ScrollToTop'
import { Home } from './pages/Home'
import { NotFound } from './pages/NotFound'

const DocsRedirect = lazy(() => import('./pages/Docs').then((m) => ({ default: m.DocsRedirect })))
const DocPage = lazy(() => import('./pages/DocPage').then((m) => ({ default: m.DocPage })))

export default function App() {
  return (
    <div className="flex min-h-screen flex-col bg-surface-900 text-ink">
      <ScrollToTop />
      <Navbar />
      <main className="flex-1">
        <Suspense fallback={<div className="shell py-24 text-sm text-muted">Loading…</div>}>
          <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/how-it-works" element={<Navigate to="/#how-it-works" replace />} />
          <Route path="/docs" element={<DocsRedirect />} />
          <Route path="/docs/:slug" element={<DocPage />} />
          <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </main>
      <Footer />
    </div>
  )
}
