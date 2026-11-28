import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'

import type { ClientInfo } from '../http/client.mts'

/**
 * What this service writes to `audit_event.action` (free text in the database; docs/data-model.md lists every action).
 * `admin_setup`: the first-run setup created the admin. `login_succeeded` and `login_failed`: a login attempt. `email_changed`: a
 * pending email change was confirmed (`detail` holds the old and the new address).
 */
export type AuditAction = 'admin_setup' | 'login_succeeded' | 'login_failed' | 'email_changed'

export interface AuditEvent {
  readonly action: AuditAction
  readonly entityType: 'admin' | null
  readonly entityId: string | null
  readonly client: ClientInfo
  /** ⚠️ Never a password, a token or a hash: the table is append-only, so whatever goes in stays for good. */
  readonly detail: Readonly<Record<string, string | number | boolean>>
}

/**
 * Appends one row to `audit_event`. Takes a `Kysely` so it can run inside a transaction (`Transaction` extends it): the row
 * then commits or rolls back with the change it describes. The app role can insert and read this table, never update or delete.
 */
export async function writeAuditEvent(db: Kysely<Database>, event: AuditEvent): Promise<void> {
  await db
    .insertInto('auditEvent')
    .values({
      action: event.action,
      entityType: event.entityType,
      entityId: event.entityId,
      ip: event.client.ip,
      userAgent: event.client.userAgent,
      detail: JSON.stringify(event.detail)
    })
    .execute()
}
