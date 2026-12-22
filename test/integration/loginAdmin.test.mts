import { randomInt, randomUUID } from 'node:crypto'

import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import { networkIdentity, pairIdentity, RATE_LIMITS, recordRateLimitHit } from '@axiumine/qpanel-common/session/rateLimit'
import { readAccessSession, readSessionHash } from '@axiumine/qpanel-common/session/sessionData'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { auditEventsFor } from '../support/audit.mts'
import { newTestClient, type TestClient } from '../support/client.mts'
import { lifetimeSeconds, parseSetCookies, verifiedRefreshToken } from '../support/cookies.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestDeps, type TestServer } from '../support/server.mts'
import { OTHER_SIGNER, rawHash, TEST_SIGNER, TEST_VERIFIER, unsealed } from '../support/sessionKeys.mts'

const LOGIN = `mutation Login($email: String!, $password: String!, $rememberMe: Boolean) {
  loginAdmin(email: $email, password: $password, rememberMe: $rememberMe) { accessToken }
}`
const PASSWORD = 'Tr0ub4dor&3xyz'
const GENERIC = 'Invalid email or password.'
const TOO_MANY = 'Too many attempts. Try again later.'

// A new admin email for every test: the per-email rate limit counts an address for an hour, across the tests of the file.
let adminEmail = ''
let run: RedisTestRun
let db: Kysely<Database>
let deps: TestDeps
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
  it('keeps the refresh cookie for 30 days when the admin asked to be remembered', async () => {
    const response = await login(newTestClient('login-remembered'), { rememberMe: true })
    const cookies = parseSetCookies(response.headers)

    expect(cookies).toHaveLength(2)
    for (const cookie of cookies) expect(Math.abs(lifetimeSeconds(cookie) - 30 * 24 * 60 * 60)).toBeLessThan(60)
  })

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
      // Kept for the 1-day cap of a session that was not asked to be remembered. `expires` has whole seconds.
      expect(Math.abs(lifetimeSeconds(cookie) - 24 * 60 * 60)).toBeLessThan(60)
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

  it('stores both session hashes signed: the public key opens them, no other key does, and neither opens at the other key', async () => {
    const response = await login(newTestClient('login-signed'))
    const { accessToken } = response.body.data.loginAdmin as { accessToken: string }
    const refreshToken = verifiedRefreshToken(parseSetCookies(response.headers), deps.keygripKeys)
    const accessKey = deps.keys.session(`access:${accessToken}`)
    const refreshKey = deps.keys.session(`refresh:${String(refreshToken)}`)

    for (const [key, elsewhere] of [
      [accessKey, refreshKey],
      [refreshKey, accessKey]
    ] as const) {
      const stored = await rawHash(run.cluster, key)
      const fields = await unsealed(run.cluster, key)

      expect(stored['sig']).toMatch(/^[0-9a-f]{128}$/)
      expect(fields['adminId']).toBe(ADMIN_ID)
      expect(fields['sig']).toBeUndefined()
      // A service that holds only SESSION_VERIFY_KEY reads it; a hash signed by another key, or copied to another key, is no session.
      expect(TEST_VERIFIER.open(key, stored)).toEqual(fields)
      expect(OTHER_SIGNER.open(key, stored)).toEqual({})
      expect(TEST_SIGNER.open(elsewhere, stored)).toEqual({})
    }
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
      throw new Error('connect ECONNREFUSED 192.0.2.201:5432')
    })

    const response = await login(newTestClient('login-db-down'))

    expect(response.status).toBe(500)
    expect(JSON.stringify(response.body)).not.toContain('192.0.2.201')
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
        throw new Error('connect ECONNREFUSED 192.0.2.201:5432')
      })

    const response = await login(newTestClient('login-reread-down'))

    expect(response.status).toBe(500)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(JSON.stringify(response.body)).not.toContain('192.0.2.201')
    expect(await indexedSessions()).toEqual(before)
    expect(await sessionKeysSince(keysBefore)).toEqual({ written: 2, alive: 0 })
  })
})

describe('loginAdmin and its limits', () => {
  /** The counter a limit keeps for `identity`: a number as text, or `null` when nothing is counted. */
  async function counter(policy: { bucket: string }, identity: string): Promise<unknown> {
    return await run.cluster.get(deps.keys.rateLimit(policy.bucket, identity))
  }

  /** The failed logins of one email from the network of one client (`loginFailure`). */
  function failuresOf(email: string, client: TestClient): Promise<unknown> {
    return counter(RATE_LIMITS.loginFailure, pairIdentity(email, networkIdentity(client.ip)))
  }

  /** `times` logins with a wrong password, every one answered 401: the limits have not refused yet. */
  async function failTimes(client: TestClient, times: number, email: string = adminEmail): Promise<void> {
    for (let attempt = 0; attempt < times; attempt++) {
      expect((await login(client, { email, password: 'wrong' })).status).toBe(401)
    }
  }

  const strangerEmail = () => `stranger-${randomUUID()}@example.com`

  it('refuses the twenty-first attempt of one address in 15 minutes, with no password comparison and no audit event', async () => {
    const client = newTestClient('login-limit-ip')
    // A made-up email each time: the failures of one email from one network have a limit of their own, below.
    for (let attempt = 0; attempt < RATE_LIMITS.loginIp.limit; attempt++) {
      expect((await login(client, { email: strangerEmail(), password: 'wrong' })).status).toBe(401)
    }
    const verify = vi.spyOn(deps.passwords, 'verify')

    const refused = await login(client)

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe(TOO_MANY)
    expect(verify).not.toHaveBeenCalled()
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(RATE_LIMITS.loginIp.limit)
    // The right password does not help once the limit is spent, and another address is not affected.
    expect((await login(client)).status).toBe(429)
    expect((await login(newTestClient('login-limit-ip-other'))).status).toBe(200)
  })

  it('counts the attempts that succeed, too', async () => {
    const client = newTestClient('login-limit-success')
    for (let attempt = 0; attempt < RATE_LIMITS.loginIp.limit; attempt++) expect((await login(client)).status).toBe(200)

    expect((await login(client)).status).toBe(429)
  })

  it('refuses the eleventh failed login of one email from one network before any password comparison, and audits nothing', async () => {
    const client = newTestClient('login-limit-failure')
    await failTimes(client, RATE_LIMITS.loginFailure.limit)
    const verify = vi.spyOn(deps.passwords, 'verify')

    const refused = await login(client, { password: 'wrong' })

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe(TOO_MANY)
    expect(refused.headers.getSetCookie()).toEqual([])
    expect(verify).not.toHaveBeenCalled()
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(RATE_LIMITS.loginFailure.limit)
    // The right password does not help, and a refusal counts nothing: the counter stays where it was.
    expect((await login(client)).status).toBe(429)
    expect(verify).not.toHaveBeenCalled()
    expect(await failuresOf(adminEmail, client)).toBe(String(RATE_LIMITS.loginFailure.limit))
  })

  it('leaves another network alone: the failures of one are not the failures of the other', async () => {
    const spent = newTestClient('login-limit-network-spent')
    await failTimes(spent, RATE_LIMITS.loginFailure.limit)

    const other = await login(newTestClient('login-limit-network-other'))

    expect(other.status).toBe(200)
    expect((await login(spent)).status).toBe(429)
  })

  it('counts an IPv6 client by its /64: two addresses of one network share the counter, another network does not', async () => {
    // The documentation range, with a /64 of its own for this test: 2001:db8:<a>:<b>::/64.
    const group = () => randomInt(0x10000).toString(16)
    const network = `2001:db8:${group()}:${group()}`
    const first = newTestClient('login-limit-v6-first', `${network}::1`)
    const second = newTestClient('login-limit-v6-second', `${network}:1:2:3:4`)
    await failTimes(first, RATE_LIMITS.loginFailure.limit)

    const sameNetwork = await login(second)
    const otherNetwork = await login(newTestClient('login-limit-v6-other', `2001:db8:${group()}:${group()}::1`))

    expect(sameNetwork.status).toBe(429)
    expect(otherNetwork.status).toBe(200)
  })

  it('refuses every login of an email once 300 failures of it are counted, from any network, and spares another email', async () => {
    await Promise.all(
      Array.from({ length: RATE_LIMITS.loginGlobal.limit }, () =>
        recordRateLimitHit(run.cluster, deps.keys, RATE_LIMITS.loginGlobal, adminEmail)
      )
    )
    const verify = vi.spyOn(deps.passwords, 'verify')
    const wrong = newTestClient('login-limit-global-wrong')

    const refused = await login(wrong, { password: 'wrong' })

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe(TOO_MANY)
    expect(await auditEventsFor(db, wrong.userAgent)).toEqual([])
    // A network that never failed, with the right password, is refused as well: the ceiling is read before the password.
    expect((await login(newTestClient('login-limit-global-right'))).status).toBe(429)
    expect(verify).not.toHaveBeenCalled()
    expect((await login(newTestClient('login-limit-global-other'), { email: strangerEmail(), password: 'wrong' })).status).toBe(
      401
    )
  })

  it('counts a failed login under the email and the network, and under the email alone, trimmed and in lower case', async () => {
    const client = newTestClient('login-limit-count')
    const stranger = strangerEmail()
    expect((await login(client, { email: `  ${adminEmail.toUpperCase()} `, password: 'wrong' })).status).toBe(401)
    expect((await login(client, { password: 'wrong' })).status).toBe(401)
    expect((await login(client, { email: stranger, password: 'wrong' })).status).toBe(401)

    expect(await failuresOf(adminEmail, client)).toBe('2')
    expect(await counter(RATE_LIMITS.loginGlobal, adminEmail)).toBe('2')
    // What was typed is counted whoever it is, so the limit says nothing about which email is the admin's.
    expect(await failuresOf(stranger, client)).toBe('1')
    expect(await counter(RATE_LIMITS.loginGlobal, stranger)).toBe('1')
    // Each counter lives for its window and no longer.
    const failureTtl = await run.cluster.ttl(
      deps.keys.rateLimit(RATE_LIMITS.loginFailure.bucket, pairIdentity(adminEmail, networkIdentity(client.ip)))
    )
    const globalTtl = await run.cluster.ttl(deps.keys.rateLimit(RATE_LIMITS.loginGlobal.bucket, adminEmail))
    expect(failureTtl).toBeGreaterThan(0)
    expect(failureTtl).toBeLessThanOrEqual(RATE_LIMITS.loginFailure.windowSeconds)
    expect(globalTtl).toBeGreaterThan(0)
    expect(globalTtl).toBeLessThanOrEqual(RATE_LIMITS.loginGlobal.windowSeconds)
  })

  it('counts nothing for a login that succeeds', async () => {
    const client = newTestClient('login-limit-no-count')

    expect((await login(client)).status).toBe(200)

    expect(await failuresOf(adminEmail, client)).toBeNull()
    expect(await counter(RATE_LIMITS.loginGlobal, adminEmail)).toBeNull()
  })

  it('forgives the failures of the email on that network after a success, not those of another email, and keeps the slow count', async () => {
    const client = newTestClient('login-limit-forgive')
    const bystander = strangerEmail()
    await failTimes(client, 3)
    await failTimes(client, 2, bystander)

    expect((await login(client)).status).toBe(200)

    expect(await failuresOf(adminEmail, client)).toBeNull()
    expect(await failuresOf(bystander, client)).toBe('2')
    expect(await counter(RATE_LIMITS.loginGlobal, adminEmail)).toBe('3')
  })

  it('gives the whole allowance back after a success: nine failures, the right password, nine more, none refused', async () => {
    const client = newTestClient('login-limit-allowance')
    await failTimes(client, RATE_LIMITS.loginFailure.limit - 1)
    expect((await login(client)).status).toBe(200)

    await failTimes(client, RATE_LIMITS.loginFailure.limit - 1)

    expect(await failuresOf(adminEmail, client)).toBe(String(RATE_LIMITS.loginFailure.limit - 1))
  })

  it("refuses an email that is not the admin's exactly as the admin's, so the limit does not tell them apart", async () => {
    const adminClient = newTestClient('login-limit-same-admin')
    const strangerClient = newTestClient('login-limit-same-stranger')
    const stranger = strangerEmail()
    await failTimes(adminClient, RATE_LIMITS.loginFailure.limit)
    await failTimes(strangerClient, RATE_LIMITS.loginFailure.limit, stranger)

    const forAdmin = await login(adminClient, { password: 'wrong' })
    const forStranger = await login(strangerClient, { email: stranger, password: 'wrong' })

    expect(forStranger.status).toBe(429)
    expect(forStranger.status).toBe(forAdmin.status)
    expect(forStranger.body).toEqual(forAdmin.body)
    expect(forStranger.headers.getSetCookie()).toEqual(forAdmin.headers.getSetCookie())
  })

  it('counts an email by its lower-case form: two addresses that only share an upper-case form do not share a counter', async () => {
    // `ß` is `SS` in upper case, so folding to upper case would put these two addresses in one bucket; lower-casing keeps them apart.
    const id = randomUUID()
    const spent = `strasse-${id}@example.com`
    const client = newTestClient('login-limit-folded')
    for (let hit = 0; hit < RATE_LIMITS.loginFailure.limit; hit++) {
      await recordRateLimitHit(run.cluster, deps.keys, RATE_LIMITS.loginFailure, pairIdentity(spent, networkIdentity(client.ip)))
    }

    const sameAddress = await login(client, { email: ` ${spent.toUpperCase()} `, password: 'wrong' })
    const otherAddress = await login(client, { email: `straße-${id}@example.com`, password: 'wrong' })

    expect(sameAddress.status).toBe(429)
    expect(otherAddress.status).toBe(401)
  })
})
