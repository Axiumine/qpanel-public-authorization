import { normalizeEmail } from '@thedoctorweb_agency/qpanel-common/auth/credentials'

import type { AppDeps } from '../../deps.mts'

export interface AuthenticatedAdmin {
  readonly id: string
  readonly email: string
}

/** What `authenticate` found. A wrong password and an unknown email are told apart here, for the audit trail, and nowhere else. */
export type Authentication =
  | { readonly outcome: 'authenticated'; readonly admin: AuthenticatedAdmin }
  | { readonly outcome: 'wrong_password'; readonly admin: AuthenticatedAdmin }
  | { readonly outcome: 'unknown_email' }

/**
 * Checks an email and a password against the admin row.
 *
 * ⚠️ **It always runs exactly one bcrypt comparison**, whether or not the email is the admin's: an unknown email is compared
 * against `passwords.dummyHash`, which has the same cost as a real hash, so a stranger cannot tell the two cases apart by the time the
 * answer takes. The caller must answer both the same way.
 */
export async function authenticate(
  deps: Pick<AppDeps, 'db' | 'passwords'>,
  rawEmail: string,
  password: string
): Promise<Authentication> {
  const email = normalizeEmail(rawEmail)
  const admin =
    email === null
      ? undefined
      : await deps.db.selectFrom('admin').select(['id', 'email', 'passwordHash']).where('email', '=', email).executeTakeFirst()

  const passwordMatches = await deps.passwords.verify(password, admin?.passwordHash ?? (await deps.passwords.dummyHash))
  if (admin === undefined) return { outcome: 'unknown_email' }

  const found = { id: String(admin.id), email: admin.email }

  return passwordMatches ? { outcome: 'authenticated', admin: found } : { outcome: 'wrong_password', admin: found }
}
