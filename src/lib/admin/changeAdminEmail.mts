import { ADMIN_ID, type Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'

import { writeAuditEvent } from '../audit/writeAuditEvent.mts'
import type { ClientInfo } from '../http/client.mts'

/**
 * Gives the singleton `admin` row the address `email` and writes the `email_changed` audit event, in one transaction: the row and
 * its trail commit or roll back together. The row is locked first, so the old address the event records is the one that was replaced.
 * Answers `false`, and writes nothing, when there is no admin row. The caller has already normalized `email`.
 */
export async function changeAdminEmail(db: Kysely<Database>, change: { email: string; client: ClientInfo }): Promise<boolean> {
  return await db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom('admin')
      .select('email')
      .where('id', '=', Number(ADMIN_ID))
      .forUpdate()
      .executeTakeFirst()
    if (current === undefined) return false

    await trx.updateTable('admin').set({ email: change.email }).where('id', '=', Number(ADMIN_ID)).execute()
    await writeAuditEvent(trx, {
      action: 'email_changed',
      entityType: 'admin',
      entityId: ADMIN_ID,
      client: change.client,
      detail: { oldEmail: current.email, newEmail: change.email }
    })

    return true
  })
}
