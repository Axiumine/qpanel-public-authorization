import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import { checkSetupToken, issueSetupToken } from '@axiumine/qpanel-common/session/oneShotTokens'
import { RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { readAccessSession, readSessionHash } from '@axiumine/qpanel-common/session/sessionData'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { auditEventsFor } from '../support/audit.mts'
import { newTestClient } from '../support/client.mts'
import { lifetimeSeconds, parseSetCookies, verifiedRefreshToken } from '../support/cookies.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestDeps, type TestServer } from '../support/server.mts'
import { OTHER_SIGNER, rawHash, TEST_VERIFIER } from '../support/sessionKeys.mts'

const SETUP = `mutation Setup($email: String!, $password: String!, $setupToken: String!) {
  setupAdmin(email: $email, password: $password, setupToken: $setupToken) { accessToken }
}`
const PASSWORD = 'Tr0ub4dor&3xyz'
const EMAIL = 'owner@example.com'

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

function setup(client: { headers: Record<string, string> }, input: { email?: string; password?: string; setupToken: string }) {
  return postGraphQL(server, SETUP, { email: EMAIL, password: PASSWORD, ...input }, client.headers)
}

describe('setupAdmin with the right token', () => {
  it('creates the admin, logs it in and consumes the token', async () => {
    const client = newTestClient('setup-ok')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(client, { setupToken })

    expect(response.status).toBe(200)
    expect(response.body.errors).toBeUndefined()
    const { accessToken } = response.body.data.setupAdmin as { accessToken: string }

    // The admin row: the normalized email and a bcrypt hash, never the password.
    const admins = await db.selectFrom('admin').select(['id', 'email', 'passwordHash']).execute()
    expect(admins).toHaveLength(1)
    expect(admins[0]).toMatchObject({ id: Number(ADMIN_ID), email: EMAIL })
    expect(admins[0]?.passwordHash).toMatch(/^\$2[aby]\$04\$/)
    expect(admins[0]?.passwordHash).not.toContain(PASSWORD)
    expect(await deps.passwords.verify(PASSWORD, admins[0]?.passwordHash ?? '')).toBe(true)

    // The refresh cookie: signed, httpOnly, SameSite=Strict, not Secure (nginx adds it), and a 1-day session behind it.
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
      email: EMAIL,
      familyId
    })
    expect(JSON.stringify(response.body)).not.toContain(String(refreshToken))

    // The token is spent, and the setup is closed.
    expect(await checkSetupToken(run.cluster, deps.keys, setupToken)).toBe(false)
    expect((await postGraphQL(server, '{ setupStatus { adminExists } }')).body.data.setupStatus.adminExists).toBe(true)

    // One audit event, with the caller and nothing secret.
    const events = await auditEventsFor(db, client.userAgent)
    expect(events).toEqual([
      { action: 'admin_setup', entityType: 'admin', entityId: ADMIN_ID, ip: client.ip, userAgent: client.userAgent, detail: {} }
    ])
  })

  it('stores the email trimmed and lower-case, and signs the session with it', async () => {
    const client = newTestClient('setup-email')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(client, { email: '  Owner@Example.COM ', setupToken })

    expect((await db.selectFrom('admin').select('email').executeTakeFirstOrThrow()).email).toBe(EMAIL)
    const accessToken = response.body.data.setupAdmin.accessToken as string
    expect((await readAccessSession(run.cluster, deps.keys, `access:${accessToken}`))?.['email']).toBe(EMAIL)
  })

  it('signs the session it opens: a reader that holds only the public key accepts it, another key does not', async () => {
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(newTestClient('setup-signed'), { setupToken })

    const key = deps.keys.session(`access:${String(response.body.data.setupAdmin.accessToken)}`)
    const stored = await rawHash(run.cluster, key)
    expect(stored['sig']).toMatch(/^[0-9a-f]{128}$/)
    expect(TEST_VERIFIER.open(key, stored)).toMatchObject({ adminId: ADMIN_ID, email: EMAIL })
    expect(OTHER_SIGNER.open(key, stored)).toEqual({})
  })

  it('refuses a second setup once the admin exists, with the same token or a new one', async () => {
    const client = newTestClient('setup-twice')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)
    await setup(client, { setupToken })

    for (const token of [setupToken, await issueSetupToken(run.cluster, deps.keys)]) {
      const second = await setup(client, { email: 'second@example.com', setupToken: token })

      expect(second.status).toBe(409)
      expect(second.body.errors[0].extensions.description).toBe('The admin account already exists.')
    }
    expect(await db.selectFrom('admin').select('email').execute()).toEqual([{ email: EMAIL }])
    expect(await auditEventsFor(db, client.userAgent)).toHaveLength(1)
  })

  it('lets exactly one of two simultaneous setups win, and writes one audit event', async () => {
    const [first, second] = [newTestClient('setup-race-a'), newTestClient('setup-race-b')]
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const responses = await Promise.all([
      setup(first, { email: 'first@example.com', setupToken }),
      setup(second, { email: 'second@example.com', setupToken })
    ])

    // Exactly one wins. The loser is refused with 409 when it reaches the insert, and with 403 when the winner has used the token by
    // the time it is checked: which one depends on the timing, and both leave one admin and one audit event.
    const [winner, loser] = responses.map((response) => response.status).sort()
    expect(winner).toBe(200)
    expect([403, 409]).toContain(loser)
    expect(await db.selectFrom('admin').select('id').execute()).toHaveLength(1)
    const events = [...(await auditEventsFor(db, first.userAgent)), ...(await auditEventsFor(db, second.userAgent))]
    expect(events.map((event) => event.action)).toEqual(['admin_setup'])
  })

  it('answers 409, and writes no audit event, when the admin appears between the check and the insert', async () => {
    const client = newTestClient('setup-lost-race')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)
    // Another request commits its admin while this one is busy hashing: the constraint, not the earlier read, decides.
    vi.spyOn(deps.passwords, 'hash').mockImplementationOnce(async () => {
      await db.insertInto('admin').values({ email: 'winner@example.com', passwordHash: 'winner-hash' }).execute()

      return 'loser-hash'
    })

    const response = await setup(client, { setupToken })

    expect(response.status).toBe(409)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(await db.selectFrom('admin').select(['email', 'passwordHash']).execute()).toEqual([
      { email: 'winner@example.com', passwordHash: 'winner-hash' }
    ])
    expect(await auditEventsFor(db, client.userAgent)).toEqual([])
  })

  it('answers a plain error, creates nothing and keeps the token when the database fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
      throw new Error('connect ECONNREFUSED 192.0.2.201:5432')
    })
    const client = newTestClient('setup-db-down')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(client, { setupToken })

    expect(response.status).toBe(500)
    expect(JSON.stringify(response.body)).not.toContain('192.0.2.201')
    expect(log).toHaveBeenCalledOnce()
    expect(await db.selectFrom('admin').select('id').execute()).toHaveLength(0)
    expect(await checkSetupToken(run.cluster, deps.keys, setupToken)).toBe(true)
  })
})

describe('setupAdmin with the wrong token', () => {
  it('answers 403 for a token that is not the issued one, creates nothing and leaves the real token alone', async () => {
    const client = newTestClient('setup-wrong-token')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(client, { setupToken: `${setupToken}x` })

    expect(response.status).toBe(403)
    expect(response.body.errors[0].message).toBe('Forbidden')
    expect(await db.selectFrom('admin').select('id').execute()).toHaveLength(0)
    expect(await checkSetupToken(run.cluster, deps.keys, setupToken)).toBe(true)
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('answers 403 when no token was ever issued', async () => {
    const response = await setup(newTestClient('setup-no-token'), { setupToken: 'anything' })

    expect(response.status).toBe(403)
  })

  it('answers 403 for the token of an earlier boot: a restart replaces it', async () => {
    const client = newTestClient('setup-old-token')
    const earlier = await issueSetupToken(run.cluster, deps.keys)
    const current = await issueSetupToken(run.cluster, deps.keys)

    expect((await setup(client, { setupToken: earlier })).status).toBe(403)
    expect((await setup(client, { setupToken: current })).status).toBe(200)
  })

  it('judges the token before the input: a wrong token with a bad email is a 403, not a 400', async () => {
    const response = await setup(newTestClient('setup-order'), { email: 'not an email', password: 'x', setupToken: 'wrong' })

    expect(response.status).toBe(403)
  })
})

describe('setupAdmin with input that breaks the rules', () => {
  it('answers 400 for an email that is not one, and keeps the token so the form can be corrected', async () => {
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(newTestClient('setup-bad-email'), { email: 'owner@localhost', setupToken })

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toBe('Enter a valid email address.')
    expect(await checkSetupToken(run.cluster, deps.keys, setupToken)).toBe(true)
    expect(await db.selectFrom('admin').select('id').execute()).toHaveLength(0)
  })

  it.each([
    ['too short', 'Abcdefgh1!x', 'at least 12 characters'],
    ['too long', `Abcdefgh1!${'x'.repeat(63)}`, 'at most 72 bytes'],
    ['too uniform', 'abcdefghijklmn', 'at least three of'],
    ['made of the email name', 'xxOwnerxx-Pass1', 'name part of your email']
  ])('answers 400 for a password that is %s', async (_label, password, fragment) => {
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    const response = await setup(newTestClient('setup-bad-password'), { password, setupToken })

    expect(response.status).toBe(400)
    expect(response.body.errors[0].extensions.description).toContain(fragment)
    expect(JSON.stringify(response.body)).not.toContain(password)
    expect(await checkSetupToken(run.cluster, deps.keys, setupToken)).toBe(true)
    expect(await db.selectFrom('admin').select('id').execute()).toHaveLength(0)
  })

  it('answers 400 when an argument is missing: it is GraphQL validation, before any resolver', async () => {
    const response = await postGraphQL(server, 'mutation { setupAdmin(email: "a@b.co") { accessToken } }')

    expect(response.status).toBe(400)
  })
})

describe('setupAdmin and its limits', () => {
  it('answers 429 after the tenth attempt of one address in the window, and 403 before', async () => {
    const client = newTestClient('setup-limit')

    for (let attempt = 0; attempt < RATE_LIMITS.setup.limit; attempt++) {
      expect((await setup(client, { setupToken: 'wrong' })).status).toBe(403)
    }
    const refused = await setup(client, { setupToken: 'wrong' })

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe('Too many attempts. Try again later.')
    // Another address is not affected.
    expect((await setup(newTestClient('setup-limit-other'), { setupToken: 'wrong' })).status).toBe(403)
  })

  it('counts the attempt before it looks at anything else: a right token over the limit is still refused', async () => {
    const client = newTestClient('setup-limit-right')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)
    for (let attempt = 0; attempt < RATE_LIMITS.setup.limit; attempt++) await setup(client, { setupToken: 'wrong' })

    const response = await setup(client, { setupToken })

    expect(response.status).toBe(429)
    expect(await db.selectFrom('admin').select('id').execute()).toHaveLength(0)
  })
})

describe('setupAdmin and the address of the caller', () => {
  it('records the socket address when no proxy is trusted, and ignores a forged X-Forwarded-For', async () => {
    const direct = await listenTestServer(createTestDeps(run, db, { trustProxy: false }))
    const client = newTestClient('setup-direct')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    try {
      const response = await postGraphQL(
        direct,
        SETUP,
        { email: EMAIL, password: PASSWORD, setupToken },
        { ...client.headers, 'x-forwarded-for': '203.0.113.9' }
      )

      expect(response.status).toBe(200)
      expect((await auditEventsFor(db, client.userAgent))[0]?.ip).toBe('127.0.0.1')
    } finally {
      await direct.stop()
    }
  })

  it('takes the last X-Forwarded-For entry, the one nginx appended, when a proxy is trusted', async () => {
    const client = newTestClient('setup-forwarded')
    const setupToken = await issueSetupToken(run.cluster, deps.keys)

    await postGraphQL(
      server,
      SETUP,
      { email: EMAIL, password: PASSWORD, setupToken },
      { 'user-agent': client.userAgent, 'x-forwarded-for': `203.0.113.9, ${client.ip}` }
    )

    expect((await auditEventsFor(db, client.userAgent))[0]?.ip).toBe(client.ip)
  })
})
