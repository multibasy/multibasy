import { masterStudioHost, masterStudioUrl } from '@/lib/master'
import { masterHealth } from '@/lib/master-health'

/**
 * The master database in the system view: always there, and only to look at. It is not a project, so
 * there is nothing to delete, pause or rename. Its Studio is for the platform owner.
 */
export async function MasterDatabaseCard({ owner }: { owner: boolean }) {
  if (!masterStudioUrl()) return null
  const services = await masterHealth()
  const down = services.filter((service) => !service.up)
  const studio = masterStudioHost()

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Master database</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            The platform&apos;s own data.{' '}
            {down.length ? `Not answering: ${down.map((s) => s.name).join(', ')}.` : 'All services answer.'}
          </p>
        </div>
        {owner && studio ? (
          <a
            className="rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            href={`https://${studio}/`}
            target="_blank"
            rel="noreferrer"
          >
            Open Studio
          </a>
        ) : null}
      </div>
      <ul className="mt-3 flex flex-wrap gap-2 text-xs">
        {services.map((service) => (
          <li
            key={service.name}
            className={`rounded px-2 py-1 ${service.up ? 'bg-emerald-500/15 text-emerald-600' : 'bg-red-500/15 text-red-500'}`}
          >
            {service.name}: {service.up ? 'up' : 'down'}
          </li>
        ))}
      </ul>
    </section>
  )
}
