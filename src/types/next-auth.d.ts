import type { DefaultSession } from 'next-auth'

declare module 'next-auth' {
  interface Session {
    user: {
      id: string
      role: string
      /** Id of this panel sign-in. */
      sessionId?: string
      /** Set instead of an id while the account has no access: pending or declined. */
      waiting?: string
    } & DefaultSession['user']
  }

  interface User {
    role?: string
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    id?: string
    role?: string
    sid?: string
  }
}
