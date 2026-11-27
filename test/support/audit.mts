import { randomUUID } from 'node:crypto'

import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'

/**
 * `audit_event` is append-only for the app role: a test cannot clean it, and the table is shared by every run and every worker.
 * A test therefore sends a `User-Agent` of its own and reads back only the rows that carry it.
 */
export function uniqueUserAgent(label: string): string {
  return `qpanel-test/${label}/${randomUUID()}`
}

export async function auditEventsFor(db: Kysely<Database>, userAgent: string) {
  return await db
    .selectFrom('auditEvent')
    .select(['action', 'entityType', 'entityId', 'ip', 'userAgent', 'detail'])
    .where('userAgent', '=', userAgent)
    .orderBy('id')
    .execute()
}
