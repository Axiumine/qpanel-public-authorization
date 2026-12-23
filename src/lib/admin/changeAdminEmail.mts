import { normalizeEmail } from '@axiumine/qpanel-common/auth/credentials'
import { type PendingEmailChange, readEmailChangeToken } from '@axiumine/qpanel-common/db/emailChange'
import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import type { ClientInfo } from '@axiumine/qpanel-common/http/client'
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
 * Gives the singleton `admin` row the new address of the pending change a token names and writes the `email_changed` audit
 * event, in one transaction: the pending change is read, the row checked and written, and the trail kept, or none of it. The
 * pending change is locked first and then the row, so what is checked (`stillApplies`) cannot move before the write, a newer
 * request cannot replace the change being applied, and the old address the event records is the one that was replaced.
 *
 * A link opened again before its pending change is deleted (twice at the same moment, or after a failure) finds the new address
 * in the row: it answers `true` and writes nothing, so one change has one event.
 *
 * Answers `false`, and writes nothing, when the token names no live change (unknown, used, replaced, expired), when its new
 * address is not in the normal form of the `admin` table (a login by it would never match, and the admin would be locked out), or
 * when the change no longer applies to the row. ⚠️ **It does not consume the token**: the caller does, once the sessions ended.
 */
export async function changeAdminEmail(db: Kysely<Database>, change: { token: string; client: ClientInfo }): Promise<boolean> {
  const { token, client } = change

  return await db.transaction().execute(async (trx) => {
    const pending = await readEmailChangeToken(trx, token)
    if (pending === null || normalizeEmail(pending.newEmail) !== pending.newEmail) return false

    // A pending change goes with the admin row (a foreign key), so where there is one there is the row.
    const current = await trx
      .selectFrom('admin')
      .select(['email', 'passwordChangedAt', 'updatedAt'])
      .where('id', '=', Number(ADMIN_ID))
      .forUpdate()
      .executeTakeFirstOrThrow()
    if (!stillApplies(current, pending)) return false
    // The row has the address already: this opening only finishes the change, and the trail has its event.
    if (current.email === pending.newEmail) return true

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
