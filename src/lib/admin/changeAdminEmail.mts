import { ADMIN_ID, type Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { PendingEmailChange } from '@thedoctorweb_agency/qpanel-common/session/oneShotTokens'
import type { Kysely } from 'kysely'

import { writeAuditEvent } from '../audit/writeAuditEvent.mts'
import type { ClientInfo } from '../http/client.mts'

/**
 * A pending change applies only to the row it was requested for: the same password, and the old address, or already the new one
 * (the second opening of a link that finishes a change whose sessions or token were left behind). A password changed since, or an
 * address changed to a third one, ends the link.
 */
function stillApplies(row: { email: string; passwordChangedAt: Date }, change: PendingEmailChange): boolean {
  return (
    row.passwordChangedAt.getTime() === change.passwordChangedAt.getTime() &&
    (row.email === change.oldEmail || row.email === change.newEmail)
  )
}

/**
 * Gives the singleton `admin` row the new address of a pending change and writes the `email_changed` audit event, in one
 * transaction: the row and its trail commit or roll back together. The row is locked first, so what the change is checked against
 * (`stillApplies`) cannot move before the write, and the old address the event records is the one that was replaced. Answers
 * `false`, and writes nothing, when there is no admin row or the change no longer applies to it. The caller has already checked
 * that the new address is in its normal form.
 */
export async function changeAdminEmail(
  db: Kysely<Database>,
  change: { pending: PendingEmailChange; client: ClientInfo }
): Promise<boolean> {
  const { pending, client } = change

  return await db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom('admin')
      .select(['email', 'passwordChangedAt'])
      .where('id', '=', Number(ADMIN_ID))
      .forUpdate()
      .executeTakeFirst()
    if (current === undefined || !stillApplies(current, pending)) return false

    await trx.updateTable('admin').set({ email: pending.newEmail }).where('id', '=', Number(ADMIN_ID)).execute()
    await writeAuditEvent(trx, {
      action: 'email_changed',
      entityType: 'admin',
      entityId: ADMIN_ID,
      client,
      detail: { oldEmail: current.email, newEmail: pending.newEmail }
    })

    return true
  })
}
