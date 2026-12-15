import type { Database } from '@axiumine/qpanel-common/db/schema'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ENDPOINT } from '../../src/app.mts'
import { openTestDatabase } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestServer } from '../support/server.mts'

let run: RedisTestRun
let db: Kysely<Database>
let server: TestServer

beforeAll(async () => {
  run = await openRedisTestRun()
  db = openTestDatabase()
  server = await listenTestServer(createTestDeps(run, db))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await server.stop()
  await db.destroy()
  await run.close()
})

describe('GET /health', () => {
  it('answers 200 with the status and the time', async () => {
    const before = Date.now()
    const response = await fetch(`${server.url}/health`)
    const body = (await response.json()) as { status: string; timestamp: string }

    expect(response.status).toBe(200)
    expect(body.status).toBe('OK')
    expect(Date.parse(body.timestamp)).toBeGreaterThanOrEqual(before - 1000)
  })
})

describe(`the GraphQL endpoint ${ENDPOINT}`, () => {
  it('is mounted at /public-authorization', () => {
    expect(ENDPOINT).toBe('/public-authorization')
  })

  it.each(['GET', 'PUT', 'DELETE', 'PATCH'])('refuses %s with 405 and says what it takes', async (method) => {
    const response = await fetch(`${server.url}${ENDPOINT}`, { method })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })

  it('refuses a GET query even with the header that lets Apollo accept one', async () => {
    const response = await fetch(`${server.url}${ENDPOINT}?query=%7B__typename%7D`, {
      headers: { 'apollo-require-preflight': 'true' }
    })

    expect(response.status).toBe(405)
  })

  it('refuses a POST whose content type a form could send, and says it is a CSRF guard (csrfPrevention)', async () => {
    const response = await fetch(`${server.url}${ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ query: '{ __typename }' })
    })

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Cross-Site Request Forgery')
  })

  it('answers a query', async () => {
    const response = await postGraphQL(server, '{ __typename }')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ data: { __typename: 'Query' } })
  })

  it('answers 400 with the standard name of the status for a body that is not JSON, and quotes nothing of it', async () => {
    const response = await fetch(`${server.url}${ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"query": "{ x }", "variables": {"password": "hunter2"'
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ message: 'Bad Request' })
  })

  it('answers 413 for a body over 100 kB', async () => {
    const response = await fetch(`${server.url}${ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ __typename }', variables: { padding: 'x'.repeat(101 * 1024) } })
    })

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({ message: 'Payload Too Large' })
  })

  it('answers 404 for any other path', async () => {
    const response = await fetch(`${server.url}/graphql`, { method: 'POST' })

    expect(response.status).toBe(404)
  })

  it('answers 500 with a fixed body, and logs the failure, when the server itself breaks', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(server.apollo, 'executeHTTPGraphQLRequest').mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 192.0.2.201:6379')
    )

    const response = await postGraphQL(server, '{ __typename }')

    expect(response.status).toBe(500)
    expect(response.body).toEqual({ message: 'Internal Server Error' })
    expect(log).toHaveBeenCalledExactlyOnceWith('Request failed: Error: connect ECONNREFUSED 192.0.2.201:6379')
  })

  it('does not log a client error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await fetch(`${server.url}${ENDPOINT}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })

    expect(log).not.toHaveBeenCalled()
  })
})

describe('what the server tells a stranger, by mode', () => {
  const TYPO = '{ setupStatuz { adminExists } }'
  const INTROSPECTION = '{ __schema { queryType { name } } }'

  it('in development, answers introspection and hints at the field a typo meant', async () => {
    const introspection = await postGraphQL(server, INTROSPECTION)
    const typo = await postGraphQL(server, TYPO)

    expect(introspection.body).toEqual({ data: { __schema: { queryType: { name: 'Query' } } } })
    expect(typo.body.errors[0].message).toContain('Did you mean "setupStatus"?')
  })

  it('when the environment does not turn it on, refuses introspection and keeps the names of the schema to itself', async () => {
    const production = await listenTestServer(createTestDeps(run, db, { introspection: false }))

    try {
      const introspection = await postGraphQL(production, INTROSPECTION)
      const typo = await postGraphQL(production, TYPO)

      expect(introspection.status).toBe(400)
      expect(introspection.body.errors[0].message).toContain('introspection')
      expect(introspection.body.data).toBeUndefined()
      expect(typo.status).toBe(400)
      expect(typo.body.errors[0].message).not.toContain('setupStatus')
      expect(await postGraphQL(production, '{ setupStatus { adminExists } }').then((response) => response.status)).toBe(200)
    } finally {
      await production.stop()
    }
  })

  it('never puts a stack trace in an error, in any mode', async () => {
    const typo = await postGraphQL(server, TYPO)

    expect(typo.body.errors[0].extensions).toEqual({ code: 'GRAPHQL_VALIDATION_FAILED' })
    expect(JSON.stringify(typo.body)).not.toContain('stacktrace')
  })
})
