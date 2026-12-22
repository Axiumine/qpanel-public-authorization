import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'

import type { Database } from '@axiumine/qpanel-common/db/schema'
import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import Keygrip from 'keygrip'
import type { Kysely } from 'kysely'

import { createServer, ENDPOINT, type ServerHandles } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'
import { createPasswordHasher } from '../../src/lib/auth/password.mts'
import type { RedisStore } from '../../src/redis.mts'
import type { RedisTestRun } from './redis.mts'
import { TEST_SIGNER } from './sessionKeys.mts'

/** Two signing keys, newest first, the shape `readKeygrip` hands the server: 64 random bytes each, base64. */
export function randomKeygripKeys(): string[] {
  return [randomBytes(64).toString('base64'), randomBytes(64).toString('base64')]
}

/** The server's dependencies, and the key material behind its `keygrip` for the tests that verify a cookie as a sibling would. */
export type TestDeps = AppDeps & { readonly keygripKeys: string[] }

/** The dependencies of a server over the test database and the test run's own Redis prefix. */
export function createTestDeps(run: RedisTestRun, db: Kysely<Database>, overrides: Partial<AppDeps> = {}): TestDeps {
  const keygripKeys = randomKeygripKeys()

  return {
    db,
    redis: run.cluster as unknown as RedisStore,
    // The keyspace of a service that writes sessions: it holds the signer (ADR-053), so every session hash it stores is signed.
    keys: createKeyspace(run.prefix, TEST_SIGNER),
    keygripKeys,
    keygrip: new Keygrip(keygripKeys, KEYGRIP_ALGORITHM),
    // 4 rounds, bcrypt's minimum: the tests need a hash that verifies, not one that is slow to guess. The 14 is proved in password.test.mts.
    passwords: createPasswordHasher(4),
    introspection: true,
    trustProxy: false,
    ...overrides
  }
}

export interface TestServer extends ServerHandles {
  /** `http://127.0.0.1:<port>`: the server listens on a free port of the loopback interface. */
  readonly url: string
  /** Drains and closes the HTTP server. */
  stop(): Promise<void>
}

/** The real server, listening on an ephemeral port. */
export async function listenTestServer(deps: AppDeps): Promise<TestServer> {
  const server = await createServer(deps)
  await new Promise<void>((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve))

  return {
    ...server,
    url: `http://127.0.0.1:${String((server.httpServer.address() as AddressInfo).port)}`,
    stop: () => server.apollo.stop()
  }
}

export interface GraphQLResponse {
  readonly status: number
  readonly headers: Headers
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads whatever shape the operation under test answers
  readonly body: any
}

/** One GraphQL POST to the endpoint, JSON in, JSON out. `headers` may replace the defaults. */
export async function postGraphQL(
  server: Pick<TestServer, 'url'>,
  query: string,
  variables: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Promise<GraphQLResponse> {
  const response = await fetch(`${server.url}${ENDPOINT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ query, variables })
  })

  return { status: response.status, headers: response.headers, body: await response.json() }
}
