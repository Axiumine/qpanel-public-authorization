import { ADMIN_ID, type Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { createSession } from '@thedoctorweb_agency/qpanel-common/session/lifecycle'
import { issueEmailChangeToken, readEmailChangeToken } from '@thedoctorweb_agency/qpanel-common/session/oneShotTokens'
import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { readAccessSession, readSessionHash } from '@thedoctorweb_agency/qpanel-common/session/sessionData'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppDeps } from '../../src/deps.mts'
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

async function openSession() {
  return await createSession(run.cluster, deps.keys, { adminId: ADMIN_ID, claims: { email: oldEmail }, rememberMe: false })
}

describe('confirmEmailChange with a pending token', () => {
  it('changes the address, ends every session, consumes the token and audits it with both addresses', async () => {
    const client = newTestClient('confirm-ok')
    const token = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)
    const sessions = [await openSession(), await openSession()]

    const response = await confirm(client, token)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ data: { confirmEmailChange: true } })
    expect(await adminEmail()).toBe(NEW_EMAIL)
    for (const { accessToken, refreshToken } of sessions) {
      expect(await readAccessSession(run.cluster, deps.keys, `access:${accessToken}`)).toBeUndefined()
      expect(await readSessionHash(run.cluster, deps.keys, `refresh:${refreshToken}`)).toEqual({})
    }
    expect(await readEmailChangeToken(run.cluster, deps.keys, token)).toBeNull()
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
    const token = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)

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
    const token = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)
    await confirm(client, token)

    const second = await confirm(client, token)

    expect(second.status).toBe(400)
    expect(second.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(1)
  })

  it('leaves the other pending tokens alone: each lives until its own 24 hours are up', async () => {
    const used = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)
    const other = await issueEmailChangeToken(run.cluster, deps.keys, 'other@example.com')

    await confirm(newTestClient('confirm-other'), used)

    expect(await readEmailChangeToken(run.cluster, deps.keys, other)).toBe('other@example.com')
  })

  it('keeps the link valid when ending the sessions fails, so opening it again finishes the change', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const client = newTestClient('confirm-retry')
    const token = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)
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
    expect(await readEmailChangeToken(run.cluster, deps.keys, token)).toBe(NEW_EMAIL)
    expect(await readAccessSession(run.cluster, deps.keys, `access:${session.accessToken}`)).toBeDefined()

    expect((await confirm(client, token)).status).toBe(200)
    expect(await readEmailChangeToken(run.cluster, deps.keys, token)).toBeNull()
    expect(await readAccessSession(run.cluster, deps.keys, `access:${session.accessToken}`)).toBeUndefined()
    expect(await adminEmail()).toBe(NEW_EMAIL)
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
    const token = await issueEmailChangeToken(run.cluster, deps.keys, 'Not An Email')

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })

  it('refuses when there is no admin row, and keeps the token', async () => {
    const client = newTestClient('confirm-no-admin')
    const token = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)
    await db.deleteFrom('admin').execute()

    const response = await confirm(client, token)

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe(INVALID_LINK)
    expect(await readEmailChangeToken(run.cluster, deps.keys, token)).toBe(NEW_EMAIL)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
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
    const token = await issueEmailChangeToken(run.cluster, deps.keys, NEW_EMAIL)
    for (let attempt = 0; attempt < RATE_LIMITS.emailConfirm.limit; attempt++) await confirm(client, 'never-issued')

    const response = await confirm(client, token)

    expect(response.status).toBe(429)
    expect(await adminEmail()).toBe(oldEmail)
    expect(await readEmailChangeToken(run.cluster, deps.keys, token)).toBe(NEW_EMAIL)
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })
})
