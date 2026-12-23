import { createHash } from 'node:crypto'

import { issueEmailChangeToken, type PendingEmailChange, readEmailChangeToken } from '@axiumine/qpanel-common/db/emailChange'
import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import { createSession } from '@axiumine/qpanel-common/session/lifecycle'
import { RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { readAccessSession, readSessionHash } from '@axiumine/qpanel-common/session/sessionData'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppDeps } from '../../src/deps.mts'
import { changeAdminEmail } from '../../src/lib/admin/changeAdminEmail.mts'
import type { RedisStore } from '../../src/redis.mts'
import { auditEventsFor } from '../support/audit.mts'
import { newTestClient, type TestClient } from '../support/client.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestServer } from '../support/server.mts'

const CONFIRM = 'mutation Confirm($token: String!) { confirmEmailChange(token: $token) }'
const LOGIN =
  'mutation Login($email: String!, $password: String!) { loginAdmin(email: $email, password: $password) { accessToken } }'
const PASSWORD = 'Tr0ub4dor&3xyz'
const INVALID_LINK = 'This link is invalid or has expired.'
const NEW_EMAIL = 'new-owner@example.com'

let oldEmail = ''
let run: RedisTestRun
let db: Kysely<Database>
let deps: AppDeps
let server: TestServer

beforeAll(async () => {
  run = await openRedisTestRun()
  db = openTestDatabase()
  deps = createTestDeps(run, db, { trustProxy: true })
  server = await listenTestServer(deps)
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await server.stop()
  await db.destroy()
  await run.close()
})

useEmptyAdminTable(() => db)

beforeEach(async () => {
  oldEmail = `owner-${crypto.randomUUID()}@example.com`
  await db
    .insertInto('admin')
    .values({ email: oldEmail, passwordHash: await deps.passwords.hash(PASSWORD) })
    .execute()
})

function confirm(client: TestClient, token: string, target: Pick<TestServer, 'url'> = server) {
  return postGraphQL(target, CONFIRM, { token }, client.headers)
}

async function adminEmail(): Promise<string | undefined> {
  return (await db.selectFrom('admin').select('email').executeTakeFirst())?.email
}

/** A token as the resource service issues it: for the admin row as it is now (its password and its `updatedAt`), to `newEmail`. */
async function issueToken(newEmail: string = NEW_EMAIL): Promise<string> {
  const row = await db.selectFrom('admin').select(['email', 'passwordChangedAt', 'updatedAt']).executeTakeFirstOrThrow()

  return await issueEmailChangeToken(db, {
    newEmail,
    oldEmail: row.email,
    passwordChangedAt: row.passwordChangedAt,
    adminUpdatedAt: row.updatedAt
  })
}

/** Lets a millisecond pass at least twice over: `updated_at` is `now()` of the statement, and a JavaScript date has milliseconds only. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20))

/** The pending change a token names, `null` once it is used, replaced or expired. */
async function pendingChange(token: string): Promise<PendingEmailChange | null> {
  return await db.transaction().execute((trx) => readEmailChangeToken(trx, token))
}

/** The address a pending token would give the admin, `undefined` once the token is gone. */
async function pendingEmail(token: string): Promise<string | undefined> {
  return (await pendingChange(token))?.newEmail
}

async function openSession() {
  return await createSession(run.cluster, deps.keys, { adminId: ADMIN_ID, claims: { email: oldEmail }, rememberMe: false })
}

describe('confirmEmailChange with a pending token', () => {
  it('changes the address, ends every session, consumes the token and audits it with both addresses', async () => {
    const client = newTestClient('confirm-ok')
    const token = await issueToken()
    const sessions = [await openSession(), await openSession()]

    const response = await confirm(client, token)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ data: { confirmEmailChange: true } })
    expect(await adminEmail()).toBe(NEW_EMAIL)
    for (const { accessToken, refreshToken } of sessions) {
      expect(await readAccessSession(run.cluster, deps.keys, `access:${accessToken}`)).toBeUndefined()
      expect(await readSessionHash(run.cluster, deps.keys, `refresh:${refreshToken}`)).toEqual({})
    }
    expect(await pendingChange(token)).toBeNull()
    expect(await auditEventsFor(db, client.userAgent)).toEqual([
      {
        action: 'email_changed',
        entityType: 'admin',
        entityId: ADMIN_ID,
        ip: client.ip,
        userAgent: client.userAgent,
        detail: { oldEmail, newEmail: NEW_EMAIL }
      }
    ])
    expect(JSON.stringify(response.body)).not.toContain(token)
  })

  it('moves the login to the new address: the old one no longer signs in, the new one does, with the same password', async () => {
    const token = await issueToken()

    await confirm(newTestClient('confirm-login'), token)

    const stale = await postGraphQL(
      server,
      LOGIN,
      { email: oldEmail, password: PASSWORD },
      newTestClient('confirm-login-old').headers
    )
    const fresh = await postGraphQL(
      server,
      LOGIN,
      { email: NEW_EMAIL, password: PASSWORD },
      newTestClient('confirm-login-new').headers
    )
    expect(stale.status).toBe(401)
    expect(fresh.status).toBe(200)
  })

  it('answers the same 400 when the link is used a second time, and changes and audits nothing more', async () => {
    const client = newTestClient('confirm-twice')
    const token = await issueToken()
    await confirm(client, token)

    const second = await confirm(client, token)

    expect(second.status).toBe(400)
    expect(second.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(1)
  })

  it('refuses the link a newer request replaced, and confirms the newer one', async () => {
    const older = await issueToken('mistyped@example.com')
    const newer = await issueToken()
    const client = newTestClient('confirm-replaced')

    const response = await confirm(client, older)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
    expect((await confirm(newTestClient('confirm-newer'), newer)).status).toBe(200)
    expect(await adminEmail()).toBe(NEW_EMAIL)
  })

  it('keeps the link valid when ending the sessions fails, so opening it again finishes the change', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const client = newTestClient('confirm-retry')
    const token = await issueToken()
    const session = await openSession()
    const down = new Proxy(run.cluster, {
      get(target, property) {
        if (property === 'hKeys') return () => Promise.reject(new Error('redis is down'))
        const member: unknown = Reflect.get(target, property)

        return typeof member === 'function'
          ? (...args: unknown[]) => (member as (...a: unknown[]) => unknown).apply(target, args)
          : member
      }
    }) as unknown as RedisStore
    const broken = await listenTestServer(createTestDeps(run, db, { trustProxy: true, redis: down, keys: deps.keys }))

    try {
      const failed = await confirm(client, token, broken)

      expect(failed.status).toBe(500)
      expect(JSON.stringify(failed.body)).not.toContain('redis is down')
    } finally {
      await broken.stop()
    }
    expect(await pendingEmail(token)).toBe(NEW_EMAIL)
    expect(await readAccessSession(run.cluster, deps.keys, `access:${session.accessToken}`)).toBeDefined()

    expect((await confirm(client, token)).status).toBe(200)
    expect(await pendingChange(token)).toBeNull()
    expect(await readAccessSession(run.cluster, deps.keys, `access:${session.accessToken}`)).toBeUndefined()
    expect(await adminEmail()).toBe(NEW_EMAIL)
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(1)
  })

  it('writes the row and its audit event once when a link is opened again before its pending change is deleted', async () => {
    const { ip, userAgent } = newTestClient('confirm-again')
    const change = { token: await issueToken(), client: { ip, userAgent } }
    const rowWrittenAt = async () => (await db.selectFrom('admin').select('updatedAt').executeTakeFirstOrThrow()).updatedAt

    expect(await changeAdminEmail(db, change)).toBe(true)
    const first = await rowWrittenAt()
    await pause()
    expect(await changeAdminEmail(db, change)).toBe(true)

    expect(await rowWrittenAt()).toEqual(first)
    expect((await auditEventsFor(db, userAgent)).map((event) => event.detail)).toEqual([{ oldEmail, newEmail: NEW_EMAIL }])
  })

  it('audits one change when the same link is opened twice at the same moment', async () => {
    const client = newTestClient('confirm-together')
    const token = await issueToken()

    const answers = await Promise.all([confirm(client, token), confirm(client, token), confirm(client, token)])

    // The later ones find the change made (200), or its pending row deleted already (400).
    expect(answers.map(({ status }) => status)).toContain(200)
    expect(answers.every(({ status }) => status === 200 || status === 400)).toBe(true)
    expect(await adminEmail()).toBe(NEW_EMAIL)
    expect(await pendingChange(token)).toBeNull()
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(1)
  })
})

describe('confirmEmailChange with a token that does not confirm', () => {
  it.each([
    ['a token nobody issued', 'never-issued'],
    ['an empty token', ''],
    ['a token the size of a request body', 'x'.repeat(90_000)]
  ])('refuses %s with one 400 and writes nothing', async (_label, token) => {
    const client = newTestClient('confirm-unknown')

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })

  it('refuses a stored address that is not in the normal form of the admin table, which no login could match', async () => {
    const client = newTestClient('confirm-malformed')
    const token = await issueToken('Not An Email')

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })

  it('refuses when there is no admin row: the pending change went with it', async () => {
    const client = newTestClient('confirm-no-admin')
    const token = await issueToken()
    await db.deleteFrom('admin').execute()

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await pendingChange(token)).toBeNull()
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })

  it('refuses a link past its 24 hours, and changes nothing', async () => {
    const client = newTestClient('confirm-expired')
    const token = await issueToken()
    await db
      .updateTable('emailChange')
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .execute()

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })

  // The pending change used to be a Redis record that nothing signed: whoever could write to Redis could move the admin's address.
  it('takes no pending change from Redis, whatever is written there', async () => {
    const client = newTestClient('confirm-forged')
    const row = await db.selectFrom('admin').select(['email', 'passwordChangedAt', 'updatedAt']).executeTakeFirstOrThrow()
    const token = `forged-${crypto.randomUUID()}`
    const forged = JSON.stringify({
      newEmail: NEW_EMAIL,
      oldEmail: row.email,
      passwordChangedAt: row.passwordChangedAt.toISOString(),
      adminUpdatedAt: row.updatedAt.toISOString()
    })
    const key = `${run.prefix}email-change:${createHash('sha256').update(token).digest('hex')}`
    await run.cluster.set(key, forged, { expiration: { type: 'EX', value: 300 } })

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })
})

describe('confirmEmailChange with a link the admin row has moved past', () => {
  const later = () => new Date(Date.now() + 60_000)

  it.each([
    ['the password changed since the request', () => ({ passwordChangedAt: later() })],
    ['the address is a third one by now', () => ({ email: 'third@example.com' })],
    ['the address is the new one, the password changed since', () => ({ email: NEW_EMAIL, passwordChangedAt: later() })]
  ])('answers the usual 400 when %s, changes nothing and ends no session', async (_label, change) => {
    const client = newTestClient('confirm-stale')
    const token = await issueToken()
    const session = await openSession()
    await db.updateTable('admin').set(change()).execute()
    const before = await db.selectFrom('admin').selectAll().executeTakeFirstOrThrow()

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await db.selectFrom('admin').selectAll().executeTakeFirstOrThrow()).toStrictEqual(before)
    expect(await readAccessSession(run.cluster, deps.keys, `access:${session.accessToken}`)).toBeDefined()
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })
})

// S-17: the row's `email` alone cannot tell "still the address the link was asked against" from "that address again, after two more changes".
describe('confirmEmailChange with a link whose admin row was written since', () => {
  it('answers the usual 400 when the address went away and came back, changes nothing and keeps the link stored', async () => {
    const client = newTestClient('confirm-there-and-back')
    const token = await issueToken()
    const session = await openSession()
    const issued = await db.selectFrom('admin').selectAll().executeTakeFirstOrThrow()
    await pause()
    await db.updateTable('admin').set({ email: 'away@example.com' }).execute()
    await pause()
    await db.updateTable('admin').set({ email: oldEmail }).execute()
    const before = await db.selectFrom('admin').selectAll().executeTakeFirstOrThrow()
    // What the link was asked against, bar one thing: the address and the password are the same, and only the row's `updatedAt` moved.
    expect(before.email).toBe(issued.email)
    expect(before.passwordChangedAt).toEqual(issued.passwordChangedAt)
    expect(before.updatedAt.getTime()).toBeGreaterThan(issued.updatedAt.getTime())

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await db.selectFrom('admin').selectAll().executeTakeFirstOrThrow()).toStrictEqual(before)
    expect(await readAccessSession(run.cluster, deps.keys, `access:${session.accessToken}`)).toBeDefined()
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
    // A refusal consumes nothing: the token is deleted last, after the row changed, and the row did not.
    expect(await pendingEmail(token)).toBe(NEW_EMAIL)
  })

  it('refuses a link asked for another address than the row holds, even when the row and its updatedAt are as they were', async () => {
    const client = newTestClient('confirm-other-old-address')
    const row = await db.selectFrom('admin').select(['passwordChangedAt', 'updatedAt']).executeTakeFirstOrThrow()
    const token = await issueEmailChangeToken(db, {
      newEmail: NEW_EMAIL,
      oldEmail: 'someone-else@example.com',
      passwordChangedAt: row.passwordChangedAt,
      adminUpdatedAt: row.updatedAt
    })

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
    expect(await pendingEmail(token)).toBe(NEW_EMAIL)
  })

  it('applies a link whose admin row has not been written since, for the old address as it stood', async () => {
    const client = newTestClient('confirm-untouched')
    const token = await issueToken()

    const response = await confirm(client, token)

    expect(response.body).toEqual({ data: { confirmEmailChange: true } })
    expect(await adminEmail()).toBe(NEW_EMAIL)
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(1)
  })
})

describe('confirmEmailChange and its rate limit', () => {
  it('answers 429 after the twentieth attempt of one address in the window, and 400 before', async () => {
    const client = newTestClient('confirm-limit')
    for (let attempt = 0; attempt < RATE_LIMITS.emailConfirm.limit; attempt++) {
      expect((await confirm(client, 'never-issued')).status).toBe(400)
    }

    const refused = await confirm(client, 'never-issued')

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe('Too many attempts. Try again later.')
    // Another address is not affected.
    expect((await confirm(newTestClient('confirm-limit-other'), 'never-issued')).status).toBe(400)
  })

  it('counts the attempt before it looks at the token: a right token over the limit is refused and stays pending', async () => {
    const client = newTestClient('confirm-limit-right')
    const token = await issueToken()
    for (let attempt = 0; attempt < RATE_LIMITS.emailConfirm.limit; attempt++) await confirm(client, 'never-issued')

    const response = await confirm(client, token)

    expect(response.status).toBe(429)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await pendingEmail(token)).toBe(NEW_EMAIL)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })
})
