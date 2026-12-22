// What the property-based tests build the service over: a database and a Redis that live in memory, so that no datastore is
// reached. Both answer only what a refused request asks for; anything else is a TypeError, which fails the property.
import { randomUUID } from 'node:crypto'

import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import Keygrip from 'keygrip'
import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult
} from 'kysely'

import { createServer } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'
import { createPasswordHasher } from '../../src/lib/auth/password.mts'
import { TEST_SIGNER } from '../support/sessionKeys.mts'

/** The cheapest cost bcrypt takes: the comparison is real, the time is not. */
export const ROUNDS = 4
export const PREFIX = 'qpanel_dev:'

export interface AdminRow {
  readonly id: number
  readonly email: string
  readonly passwordHash: string
}

export interface World {
  readonly deps: AppDeps
  /** Every parameter of every statement sent to the database. */
  readonly parameters: unknown[]
  /** Every key a Redis command named. */
  readonly keys: string[]
}

export function makeWorld({ admin, stored = {} }: { admin?: AdminRow; stored?: Record<string, string> } = {}): World {
  const parameters: unknown[] = []
  const keys: string[] = []

  class MemoryDriver extends DummyDriver {
    override async acquireConnection() {
      const connection = await super.acquireConnection()
      return {
        ...connection,
        executeQuery: <Row>(query: CompiledQuery): Promise<QueryResult<Row>> => {
          parameters.push(...query.parameters)
          const found = admin !== undefined && query.parameters.includes(admin.email)
          return Promise.resolve({ rows: (found ? [admin] : []) as Row[] })
        }
      }
    }
  }

  const note = <T>(key: string, answer: T): Promise<T> => {
    keys.push(key)
    return Promise.resolve(answer)
  }
  const redis = {
    // Every attempt is the first of its window: no property is about the rate limit.
    incr: (key: string) => note(key, 1),
    ttl: (key: string) => note(key, 60),
    expire: (key: string) => note(key, 1),
    get: (key: string) => note(key, stored[key] ?? null)
  }

  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new MemoryDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler()
    }
  })

  const deps = {
    db,
    redis,
    keys: createKeyspace(PREFIX, TEST_SIGNER),
    keygrip: new Keygrip([randomUUID()], KEYGRIP_ALGORITHM),
    passwords: createPasswordHasher(ROUNDS),
    introspection: false,
    trustProxy: false
  } as unknown as AppDeps

  return { deps, parameters, keys }
}

export interface Answer {
  readonly status: number
  readonly text: string
}

export interface Service {
  post(body: string, contentType?: string): Promise<Answer>
  stop(): Promise<void>
}

/** The real server over `deps`, on a loopback port the system chooses. */
export async function serve(deps: AppDeps): Promise<Service> {
  const { httpServer, apollo } = await createServer(deps)
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as { port: number }

  return {
    post: async (body, contentType = 'application/json') => {
      const response = await fetch(`http://127.0.0.1:${String(port)}/public-authorization`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body
      })
      return { status: response.status, text: await response.text() }
    },
    stop: () => apollo.stop()
  }
}
