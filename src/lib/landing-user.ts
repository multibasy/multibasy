import { prisma } from './db'
import { landingFor } from './landing'
import { isSystemAdmin } from './system-admin'

/** The default landing of a signed-in account, from its role as the database has it now. */
export async function defaultLandingOf(userId: string): Promise<{ destination: string; systemAdmin: boolean }> {
  const record = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, disabled: true } })
  // A disabled or missing account is not an administrator, whatever its stored role says.
  const systemAdmin = record !== null && !record.disabled && isSystemAdmin(record.role)
  return { destination: landingFor(systemAdmin), systemAdmin }
}
