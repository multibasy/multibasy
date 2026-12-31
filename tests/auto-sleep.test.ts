import { describe, expect, it } from 'vitest'
import { decideAutoSleep, DEFAULT_AUTO_SLEEP_DAYS, type ProjectActivity } from '@/lib/auto-sleep'

const DAY = 24 * 60 * 60 * 1000
const now = Date.parse('2027-01-10T00:00:00Z')

const project = (overrides: Partial<ProjectActivity> = {}): ProjectActivity => ({
  id: 'p1', slug: 'p1-slug', lastActiveAt: null, hasScheduleOrCron: false, activityUnknown: false,
  ...overrides,
})

describe('decideAutoSleep', () => {
  it('leaves a project alone when it was used inside the window', () => {
    const p = project({ lastActiveAt: new Date(now - 1 * DAY) })
    expect(decideAutoSleep([p], { now, idleDays: 2 })).toEqual([])
  })

  it('sleeps a project once the window since its last use has fully elapsed', () => {
    const p = project({ lastActiveAt: new Date(now - 2 * DAY) })
    expect(decideAutoSleep([p], { now, idleDays: 2 })).toEqual([p])
  })

  it('never sleeps a project with no real reading yet, however that came to be - never derived from creation', () => {
    const neverRead = project({ lastActiveAt: null })
    expect(decideAutoSleep([neverRead], { now, idleDays: 2 })).toEqual([])
  })

  it('never sleeps a project with its own schedule or cron jobs, however long since it was used', () => {
    const p = project({ lastActiveAt: new Date(now - 100 * DAY), hasScheduleOrCron: true })
    expect(decideAutoSleep([p], { now, idleDays: 2 })).toEqual([])
  })

  it('never sleeps a project whose activity this pass could not be fully trusted, however long since its last real reading', () => {
    const p = project({ lastActiveAt: new Date(now - 100 * DAY), activityUnknown: true })
    expect(decideAutoSleep([p], { now, idleDays: 2 })).toEqual([])
  })

  it('defaults to 2 days when no idleDays is given', () => {
    const justUnder = project({ lastActiveAt: new Date(now - (2 * DAY - 1000)) })
    const justOver = project({ lastActiveAt: new Date(now - 2 * DAY) })
    expect(DEFAULT_AUTO_SLEEP_DAYS).toBe(2)
    expect(decideAutoSleep([justUnder, justOver], { now })).toEqual([justOver])
  })

  it('one project failing the window does not affect another in the same pass', () => {
    const sleepy = project({ id: 'a', lastActiveAt: new Date(now - 10 * DAY) })
    const active = project({ id: 'b', lastActiveAt: new Date(now - 1 * DAY) })
    expect(decideAutoSleep([sleepy, active], { now, idleDays: 2 })).toEqual([sleepy])
  })
})
