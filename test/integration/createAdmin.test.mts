import { ADMIN_ID, type Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createAdmin } from '../../src/lib/admin/createAdmin.mts'
import { auditEventsFor, uniqueUserAgent } from '../support/audit.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'

let db: Kysely<Database>

beforeAll(() => {
  db = openTestDatabase()
})

afterAll(async () => {
  await db.destroy()
})

useEmptyAdminTable(() => db)

describe('createAdmin', () => {
  it('inserts the singleton row and its audit event together, and answers the id', async () => {
    const userAgent = uniqueUserAgent('create-admin')

    const adminId = await createAdmin(db, {
      email: 'owner@example.com',
      passwordHash: 'a-hash',
      client: { ip: '10.1.2.3', userAgent }
    })

    expect(adminId).toBe(ADMIN_ID)
    expect(await db.selectFrom('admin').select(['id', 'email', 'passwordHash']).execute()).toEqual([
      { id: Number(ADMIN_ID), email: 'owner@example.com', passwordHash: 'a-hash' }
    ])
    expect(await auditEventsFor(db, userAgent)).toEqual([
      { action: 'admin_setup', entityType: 'admin', entityId: ADMIN_ID, ip: '10.1.2.3', userAgent, detail: {} }
    ])
  })

  it('answers null, and writes nothing, when the admin already exists', async () => {
    await createAdmin(db, { email: 'owner@example.com', passwordHash: 'first', client: { ip: null, userAgent: null } })
    const userAgent = uniqueUserAgent('create-admin-twice')

    const second = await createAdmin(db, { email: 'other@example.com', passwordHash: 'second', client: { ip: null, userAgent } })

    expect(second).toBeNull()
    expect(await db.selectFrom('admin').select(['email', 'passwordHash']).execute()).toEqual([
      { email: 'owner@example.com', passwordHash: 'first' }
    ])
    expect(await auditEventsFor(db, userAgent)).toEqual([])
  })

  it('rolls the admin back when the audit event cannot be written, and throws', async () => {
    const userAgent = uniqueUserAgent('create-admin-rollback')

    await expect(
      createAdmin(db, { email: 'owner@example.com', passwordHash: 'a-hash', client: { ip: 'not-an-address', userAgent } })
    ).rejects.toMatchObject({ code: '22P02' })

    expect(await db.selectFrom('admin').select('id').execute()).toEqual([])
    expect(await auditEventsFor(db, userAgent)).toEqual([])
  })

  it('stores the audit event without an address or a user agent when the caller has none', async () => {
    await createAdmin(db, { email: 'owner@example.com', passwordHash: 'a-hash', client: { ip: null, userAgent: null } })

    const [event] = await db
      .selectFrom('auditEvent')
      .select(['ip', 'userAgent'])
      .where('action', '=', 'admin_setup')
      .where('userAgent', 'is', null)
      .orderBy('id', 'desc')
      .limit(1)
      .execute()

    expect(event).toEqual({ ip: null, userAgent: null })
  })

  it('refuses a row whose id is not 1: the table is a singleton', async () => {
    await expect(
      db.insertInto('admin').values({ id: 2, email: 'x@example.com', passwordHash: 'h' }).execute()
    ).rejects.toMatchObject({
      code: '23514'
    })
  })
})
