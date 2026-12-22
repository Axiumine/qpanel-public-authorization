import { writeAuditEvent as appendAuditEvent } from '@axiumine/qpanel-common/audit/writeAuditEvent'

/**
 * What this service writes to `audit_event.action` (free text in the database; docs/data-model.md lists every action).
 * `admin_setup`: the first-run setup created the admin. `login_succeeded` and `login_failed`: a login attempt. `email_changed`: a
 * pending email change was confirmed (`detail` holds the old and the new address).
 */
export type AuditAction = 'admin_setup' | 'login_succeeded' | 'login_failed' | 'email_changed'

/** qpanel-common's writer, typed to the actions of this service. */
export const writeAuditEvent: typeof appendAuditEvent<AuditAction> = appendAuditEvent
