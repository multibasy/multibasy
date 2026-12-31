/** "When to try again", for the sign-up form and the sign-in page. Client safe. */
export function waitPhrase(minutes: number): string {
  const left = Math.max(1, Math.ceil(minutes))
  if (left < 60) return `in about ${left} minute${left === 1 ? '' : 's'}`
  const hours = Math.ceil(left / 60)
  return `in about ${hours} hour${hours === 1 ? '' : 's'}`
}

export const signupRefusal = (minutes: number) => `Too many new accounts just now. Try again ${waitPhrase(minutes)}.`
