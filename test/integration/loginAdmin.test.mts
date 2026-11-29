import { randomUUID } from 'node:crypto'

import { ADMIN_ID, type Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { assertUnderRateLimit, RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { readAccessSession, readSessionHash } from '@thedoctorweb_agency/qpanel-common/session/sessionData'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AppDeps } from '../../src/deps.mts'
import { auditEventsFor } from '../support/audit.mts'
import { newTestClient, type TestClient } from '../support/client.mts'
import { parseSetCookies, verifiedRefreshToken } from '../support/cookies.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestServer } from '../support/server.mts'

const LOGIN = `mutation Login($email: String!, $password: String!, $rememberMe: Boolean) {
  loginAdmin(email: $email, password: $password, rememberMe: $rememberMe) { accessToken }
}`
const PASSWORD = 'Tr0ub4dor&3xyz'
const GENERIC = 'Invalid email or password.'

// A new admin email for every test: the per-email rate limit counts an address for an hour, across the tests of the file.
let adminEmail = ''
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
  adminEmail = `owner-${randomUUID()}@example.com`
  await db
    .insertInto('admin')
    .values({ email: adminEmail, passwordHash: await deps.passwords.hash(PASSWORD) })
    .execute()
})

function login(client: TestClient, input: { email?: string; password?: string; rememberMe?: boolean | null | undefined } = {}) {
  return postGraphQL(server, LOGIN, { email: adminEmail, password: PASSWORD, ...input }, client.headers)
}

describe('loginAdmin with the right credentials', () => {
  it('opens a session: the access token in the payload, the signed refresh cookie, one audit event', async () => {
    const client = newTestClient('login-ok')

    const response = await login(client)

    expect(response.status).toBe(200)
    expect(response.body.errors).toBeUndefined()
    const { accessToken } = response.body.data.loginAdmin as { accessToken: string }

    const cookies = parseSetCookies(response.headers)
    expect(cookies.map((cookie) => cookie.name).sort()).toEqual(['refresh_token', 'refresh_token.sig'])
    for (const cookie of cookies) {
      expect(cookie.attributes).toContain('httponly')
      expect(cookie.attributes).toContain('samesite=strict')
      expect(cookie.attributes).not.toContain('secure')
    }
    const refreshToken = verifiedRefreshToken(cookies, deps.keygripKeys)
    expect(refreshToken).toMatch(/^[0-9a-f-]{36}$/)
    const refreshHash = await readSessionHash(run.cluster, deps.keys, `refresh:${refreshToken}`)
    expect(refreshHash).toMatchObject({ adminId: ADMIN_ID, sessionCapDays: '1' })

    // The access session: readable under the prefixed token, for the admin, with the email and the refresh session's family.
    const familyId = refreshHash['familyId']
    expect(familyId).toMatch(/^[0-9a-f-]{36}$/)
    expect(await readAccessSession(run.cluster, deps.keys, `access:${accessToken}`)).toEqual({
      adminId: ADMIN_ID,
      email: adminEmail,
      familyId
    })

    expect(await auditEventsFor(db, client.userAgent)).toEqual([
      {
        action: 'login_succeeded',
        entityType: 'admin',
        entityId: ADMIN_ID,
        ip: client.ip,
        userAgent: client.userAgent,
        detail: { rememberMe: false }
      }
    ])
  })

  it('keeps the session 30 days with rememberMe, and 1 day for anything but true', async () => {
    const remembered = await login(newTestClient('login-remember'), { rememberMe: true })
    const refreshOf = (response: typeof remembered) => verifiedRefreshToken(parseSetCookies(response.headers), deps.keygripKeys)

    expect(await readSessionHash(run.cluster, deps.keys, `refresh:${refreshOf(remembered)}`)).toMatchObject({
      sessionCapDays: '30'
    })
    for (const rememberMe of [false, null, undefined]) {
      const forgotten = await login(newTestClient('login-forget'), { rememberMe })

      expect(await readSessionHash(run.cluster, deps.keys, `refresh:${refreshOf(forgotten)}`)).toMatchObject({
        sessionCapDays: '1'
      })
    }
  })

  it('records rememberMe in the audit event', async () => {
    const client = newTestClient('login-remember-audit')

    await login(client, { rememberMe: true })

    expect((await auditEventsFor(db, client.userAgent))[0]?.detail).toEqual({ rememberMe: true })
  })

  it('takes the email in any case and with spaces around it', async () => {
    const response = await login(newTestClient('login-case'), { email: `  ${adminEmail.toUpperCase()} ` })

    expect(response.status).toBe(200)
  })

  it('opens a session of its own every time, and each one is readable', async () => {
    const first = await login(newTestClient('login-twice-a'))
    const second = await login(newTestClient('login-twice-b'))
    const tokens = [first, second].map((response) => response.body.data.loginAdmin.accessToken as string)

    expect(tokens[0]).not.toBe(tokens[1])
    for (const token of tokens)
      expect(await readAccessSession(run.cluster, deps.keys, `access:${token}`)).toMatchObject({ adminId: ADMIN_ID })
  })
})

describe('loginAdmin with credentials that are wrong', () => {
  it('answers 401 with the generic message for a wrong password, sets no cookie and audits it with the admin and its email', async () => {
    const client = newTestClient('login-wrong-password')

    const response = await login(client, { password: 'not the password' })

    expect(response.status).toBe(401)
    expect(response.body.errors[0].message).toBe('Unauthorized')
    expect(response.body.errors[0].extensions.description).toBe(GENERIC)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(await auditEventsFor(db, client.userAgent)).toEqual([
      {
        action: 'login_failed',
        entityType: 'admin',
        entityId: ADMIN_ID,
        ip: client.ip,
        userAgent: client.userAgent,
        detail: { reason: 'wrong_password', email: adminEmail }
      }
    ])
  })

  it('answers the very same 401 for an email that is not the admin, and stores nothing of what was typed', async () => {
    const wrongPassword = await login(newTestClient('login-compare'), { password: 'not the password' })
    const client = newTestClient('login-unknown')
    const typed = 'stranger-secret-handle@example.com'

    const unknown = await login(client, { email: typed, password: 'a typed password' })

    expect(unknown.status).toBe(wrongPassword.status)
    expect(unknown.body.errors[0].message).toBe(wrongPassword.body.errors[0].message)
    expect(unknown.body.errors[0].extensions).toEqual(wrongPassword.body.errors[0].extensions)
    expect(unknown.headers.getSetCookie()).toEqual([])
    const events = await auditEventsFor(db, client.userAgent)
    expect(events).toEqual([
      {
        action: 'login_failed',
        entityType: null,
        entityId: null,
        ip: client.ip,
        userAgent: client.userAgent,
        detail: { reason: 'unknown_email' }
      }
    ])
    expect(JSON.stringify(events)).not.toContain('stranger')
    expect(JSON.stringify(events)).not.toContain('a typed password')
  })

  it('answers the same 401 for a string that is not an email at all, without asking the database about it', async () => {
    const client = newTestClient('login-not-an-email')
    const select = vi.spyOn(db, 'selectFrom')

    const response = await login(client, { email: 'not an email' })

    expect(select).not.toHaveBeenCalled()

    expect(response.status).toBe(401)
    expect(response.body.errors[0].extensions.description).toBe(GENERIC)
    expect((await auditEventsFor(db, client.userAgent))[0]?.detail).toEqual({ reason: 'unknown_email' })
  })

  it('answers 401 while there is no admin yet', async () => {
    await db.deleteFrom('admin').execute()

    const response = await login(newTestClient('login-no-admin'))

    expect(response.status).toBe(401)
    expect(response.body.errors[0].extensions.description).toBe(GENERIC)
  })

  it('runs exactly one password comparison whoever the email is: against the real hash, or against the dummy one', async () => {
    const dummyHash = await deps.passwords.dummyHash
    const verify = vi.spyOn(deps.passwords, 'verify')
    const { passwordHash: storedHash } = await db.selectFrom('admin').select('passwordHash').executeTakeFirstOrThrow()

    await login(newTestClient('login-compare-known'), { password: 'wrong' })
    await login(newTestClient('login-compare-unknown'), { email: 'nobody@example.com', password: 'wrong' })
    await login(newTestClient('login-compare-invalid'), { email: 'nobody', password: 'wrong' })

    expect(verify.mock.calls).toEqual([
      ['wrong', storedHash],
      ['wrong', dummyHash],
      ['wrong', dummyHash]
    ])
  })

  it('never lets an unknown email in, even if the comparison says the password matches', async () => {
    vi.spyOn(deps.passwords, 'verify').mockResolvedValue(true)

    const response = await login(newTestClient('login-forced-match'), { email: 'nobody@example.com' })

    expect(response.status).toBe(401)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('does not hide a failure of the database behind a 401', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(db, 'selectFrom').mockImplementationOnce(() => {
      throw new Error('connect ECONNREFUSED 192.168.100.201:5432')
    })

    const response = await login(newTestClient('login-db-down'))

    expect(response.status).toBe(500)
    expect(JSON.stringify(response.body)).not.toContain('192.168')
  })
})

describe('loginAdmin while the credentials change under it', () => {
  /** Runs `change` after the password has been compared: the window a concurrent password or email change lands in. */
  function afterTheComparison(change: () => Promise<unknown>) {
    const { verify } = deps.passwords
    vi.spyOn(deps.passwords, 'verify').mockImplementationOnce(async (password, passwordHash) => {
      const matches = await verify(password, passwordHash)
      await change()

      return matches
    })
  }

  async function indexedSessions(): Promise<string[]> {
    return Object.keys(await run.cluster.hGetAll(deps.keys.sessionIndex(ADMIN_ID))).sort()
  }

  /** The access and refresh session keys this file has written: a session key is the prefix and a token's digest. */
  function sessionKeys(): string[] {
    return run.touched().filter((key) => /^[0-9a-f]{64}$/.test(key.slice(run.prefix.length)))
  }

  /** Of the session keys written since `before` was taken: how many there are, and how many still exist. */
  async function sessionKeysSince(before: string[]): Promise<{ written: number; alive: number }> {
    const written = sessionKeys().filter((key) => !before.includes(key))
    const alive = await Promise.all(written.map((key) => run.cluster.exists(key)))

    return { written: written.length, alive: alive.filter((count) => count === 1).length }
  }

  it.each([
    ['the password', async () => ({ passwordHash: await deps.passwords.hash('An0ther-Passw0rd!') })],
    ['the email', async () => ({ email: `moved-${randomUUID()}@example.com` })]
  ])('answers the same 401 when %s changed, and leaves no session behind', async (_label, change) => {
    const client = newTestClient('login-changed-meanwhile')
    const values = await change()
    const before = await indexedSessions()
    const keysBefore = sessionKeys()
    afterTheComparison(() => db.updateTable('admin').set(values).execute())

    const response = await login(client)

    expect(response.status).toBe(401)
    expect(response.body.errors[0].extensions.description).toBe(GENERIC)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(await indexedSessions()).toEqual(before)
    expect(await sessionKeysSince(keysBefore)).toEqual({ written: 2, alive: 0 })
    expect(await auditEventsFor(db, client.userAgent)).toMatchObject([
      { action: 'login_succeeded', entityType: 'admin', entityId: ADMIN_ID, detail: { rememberMe: false } },
      {
        action: 'login_failed',
        entityType: 'admin',
        entityId: ADMIN_ID,
        ip: client.ip,
        detail: { reason: 'credentials_changed', email: adminEmail }
      }
    ])
  })

  it('ends the session when the second read of the admin row fails, and answers 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const before = await indexedSessions()
    const keysBefore = sessionKeys()
    const select = db.selectFrom.bind(db)
    vi.spyOn(db, 'selectFrom')
      .mockImplementationOnce(select)
      .mockImplementationOnce(() => {
        throw new Error('connect ECONNREFUSED 192.168.100.201:5432')
      })

    const response = await login(newTestClient('login-reread-down'))

    expect(response.status).toBe(500)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(JSON.stringify(response.body)).not.toContain('192.168')
    expect(await indexedSessions()).toEqual(before)
    expect(await sessionKeysSince(keysBefore)).toEqual({ written: 2, alive: 0 })
  })
})

describe('loginAdmin and its limits', () => {
  it('refuses the twenty-first attempt of one address in 15 minutes, with no password comparison and no audit event', async () => {
    const client = newTestClient('login-limit-ip')
    for (let attempt = 0; attempt < RATE_LIMITS.loginIp.limit; attempt++) {
      expect((await login(client, { password: 'wrong' })).status).toBe(401)
    }
    const verify = vi.spyOn(deps.passwords, 'verify')

    const refused = await login(client)

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe('Too many attempts. Try again later.')
    expect(verify).not.toHaveBeenCalled()
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(RATE_LIMITS.loginIp.limit)
    // The right password does not help once the limit is spent, and another address is not affected.
    expect((await login(client)).status).toBe(429)
    expect((await login(newTestClient('login-limit-ip-other'))).status).toBe(200)
  })

  it('refuses the fifty-first attempt on one email in an hour, from whatever address, and counts the email in any case and trimmed', async () => {
    for (let attempt = 0; attempt < RATE_LIMITS.loginEmail.limit; attempt++) {
      const email = [adminEmail, adminEmail.toUpperCase(), `  ${adminEmail} `][attempt % 3] ?? adminEmail
      expect((await login(newTestClient('login-limit-email'), { email, password: 'wrong' })).status).toBe(401)
    }

    const refused = await login(newTestClient('login-limit-email-last'))

    expect(refused.status).toBe(429)
    // Another email is not affected by it.
    expect(
      (await login(newTestClient('login-limit-email-other'), { email: 'other@example.com', password: 'wrong' })).status
    ).toBe(401)
  })

  it('counts an email by its lower-case form: two addresses that only share an upper-case form do not share a counter', async () => {
    // `ß` is `SS` in upper case, so folding to upper case would put these two addresses in one bucket; lower-casing keeps them apart.
    const id = randomUUID()
    const spent = `strasse-${id}@example.com`
    for (let attempt = 0; attempt < RATE_LIMITS.loginEmail.limit; attempt++) {
      await assertUnderRateLimit(run.cluster, deps.keys, RATE_LIMITS.loginEmail, spent)
    }

    const sameAddress = await login(newTestClient('login-limit-folded-same'), { email: spent.toUpperCase(), password: 'wrong' })
    const otherAddress = await login(newTestClient('login-limit-folded-other'), {
      email: `stra\u00dfe-${id}@example.com`,
      password: 'wrong'
    })

    expect(sameAddress.status).toBe(429)
    expect(otherAddress.status).toBe(401)
  })

  it('counts the attempts that succeed, too', async () => {
    const client = newTestClient('login-limit-success')
    for (let attempt = 0; attempt < RATE_LIMITS.loginIp.limit; attempt++) expect((await login(client)).status).toBe(200)

    expect((await login(client)).status).toBe(429)
  })
})
