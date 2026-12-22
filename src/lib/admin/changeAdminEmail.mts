import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import type { ClientInfo } from '@axiumine/qpanel-common/http/client'
import type { PendingEmailChange } from '@axiumine/qpanel-common/session/oneShotTokens'
import type { Kysely } from 'kysely'

import { writeAuditEvent } from '../audit/writeAuditEvent.mts'

/**
 * A pending change applies only to the row it was requested for: the same password, and the row as it was (`updated_at`) with the old
 * address, or already the new one (the second opening of a link that finishes a change whose sessions or token were left behind). A
 * password changed since, or an address changed to a third one, ends the link, and so does **an address that went away and came back**
 * (S-17): a link for A to X would apply again once the admin went A, B, A, because the row says A again, but the row was written
 * twice meanwhile and `updated_at` says so.
 */
function stillApplies(row: { email: string; passwordChangedAt: Date; updatedAt: Date }, change: PendingEmailChange): boolean {
  return (
    row.passwordChangedAt.getTime() === change.passwordChangedAt.getTime() &&
    ((row.email === change.oldEmail && row.updatedAt.getTime() === change.adminUpdatedAt.getTime()) ||
      row.email === change.newEmail)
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
      .select(['email', 'passwordChangedAt', 'updatedAt'])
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
