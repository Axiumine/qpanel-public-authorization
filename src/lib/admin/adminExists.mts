import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'

/** Whether the singleton `admin` row exists: the one fact that decides if the first-run setup is open. */
export async function adminExists(db: Kysely<Database>): Promise<boolean> {
  const row = await db.selectFrom('admin').select('id').limit(1).executeTakeFirst()

  return row !== undefined
}
