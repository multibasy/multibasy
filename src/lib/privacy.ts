/** The operator's privacy page, or null when none is set. Only a web address is ever linked. */
export function privacyUrl(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.PRIVACY_URL?.trim()
  return value && /^https?:\/\/\S+$/i.test(value) ? value : null
}
