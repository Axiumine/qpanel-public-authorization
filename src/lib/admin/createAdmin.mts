import type { Database } from '@axiumine/qpanel-common/db/schema'
import type { ClientInfo } from '@axiumine/qpanel-common/http/client'
import type { Kysely } from 'kysely'
import pg from 'pg'

import { writeAuditEvent } from '../audit/writeAuditEvent.mts'

/** PostgreSQL's SQLSTATE for a unique violation: the admin row's primary key is `id = 1`, so a second insert fails with it. */
const UNIQUE_VIOLATION = '23505'

function isUniqueViolation(error: unknown): boolean {
  return error instanceof pg.DatabaseError && error.code === UNIQUE_VIOLATION
}

export interface NewAdmin {
  readonly email: string
  readonly passwordHash: string
  readonly client: ClientInfo
}

/**
 * Inserts the singleton `admin` row and its `admin_setup` audit event in one transaction, and answers the admin's id, or `null`
 * when the row already exists (another request won the race: the constraint is what decides, not a read before it). Any other
 * failure, the audit insert's included, rolls the admin back and is thrown.
 */
export async function createAdmin(db: Kysely<Database>, admin: NewAdmin): Promise<string | null> {
  try {
    return await db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('admin')
        .values({ email: admin.email, passwordHash: admin.passwordHash })
        .returning('id')
        .executeTakeFirstOrThrow()
      const adminId = String(row.id)

      await writeAuditEvent(trx, {
        action: 'admin_setup',
        entityType: 'admin',
        entityId: adminId,
        client: admin.client,
        detail: {}
      })

      return adminId
    })
  } catch (error) {
    if (isUniqueViolation(error)) return null
    throw error
  }
}
