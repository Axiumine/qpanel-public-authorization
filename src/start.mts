import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createDatabase } from '@axiumine/qpanel-common/db/createDatabase'
import {
  createKeygripRing,
  KEYGRIP_ALGORITHM,
  KEYGRIP_POLL_MS,
  readKek,
  readKeygrip,
  watchKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { createSessionSigner, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import Keygrip from 'keygrip'

import { createServer, ENDPOINT } from './app.mts'
import { type Config, loadConfig } from './config.mts'
import type { AppDeps } from './deps.mts'
import { createPasswordHasher } from './lib/auth/password.mts'
import { createCleanupStack } from './lib/cleanupStack.mts'
import { logError } from './lib/log.mts'
import { announceSetupToken } from './lib/setup/setupToken.mts'
import type { Output } from './output.mts'
import { connectRedis } from './redis.mts'

/** Shown in `pg_stat_activity.application_name`: tells this service's connections apart on the server. */
export const APPLICATION_NAME = 'qpanel-public-authorization'

/**
 * The most connections the pool opens. The app role is limited to 40 for the four services (`sql/bootstrap.sql` of
 * `qpanel-db-setup`), and a login or a setup needs one at a time, so each service keeps its share small.
 */
export const DATABASE_POOL_SIZE = 5

/** An idle connection the server dropped (a restart, a failover): the pool already replaced it, so this is a notice. */
export function reportPoolError(error: Error): void {
  logError('PostgreSQL pool error', error)
}

/** A running service. */
export interface Service {
  /** The port it listens on: the configured one, or the one the system picked for `PORT=0`. */
  readonly port: number
  /** Drains the HTTP server, then closes the database pool and Redis. Safe to call twice. */
  stop(): Promise<void>
}

/**
 * Starts listening and answers the port. `once` rejects with the first `error` event (the port is taken, the address is not ours)
 * and removes both of its listeners when it settles, so a later error is not swallowed.
 */
async function listen(server: Server, { port, host }: Pick<Config, 'port' | 'host'>): Promise<number> {
  server.listen({ port, host })
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

/**
 * The composition root: reads the configuration, connects Redis and PostgreSQL, loads the Keygrip signing keys, builds the
 * server and listens. Whatever fails on the way releases what was opened before it and rejects with the cause, so the process
 * leaves with a non-zero code instead of half a service.
 *
 * A rotation of the signing keys needs no restart: the Keygrip record is polled every `keygripPollMs` (the tests shorten it)
 * and the new keys replace the old ones in the one `Keygrip` the app signs with (`createKeygripRing`). A poll that fails
 * is logged and keeps the keys the service has. A new `KEYGRIP_KEK` comes from the environment, so it still needs a restart.
 *
 * ⚠️ `env` is `process.env` in the service. koa-utils builds its Redis client from `process.env` when it is first imported, so
 * the Redis variables must be in `process.env`; `REDIS_KEY`, `DATABASE_URL` and the rest are read from `env` here.
 */
export async function start(env: NodeJS.ProcessEnv, output: Output, keygripPollMs: number = KEYGRIP_POLL_MS): Promise<Service> {
  const config = loadConfig(env)
  // S-01, ADR-053: the readers (resource, logout) are given the public key of this signing key. A writer that finds one set and wrong stops here,
  // loudly, instead of signing sessions that no reader would accept.
  if (config.sessionVerifyKey !== undefined && config.sessionVerifyKey !== sessionVerifyKeyOf(config.sessionSigningKey)) {
    throw new Error(
      'SESSION_VERIFY_KEY is not the public key of SESSION_SIGNING_KEY: carry the new one to the resource and logout services.'
    )
  }
  const keys = createKeyspace(config.redisKey, createSessionSigner(config.sessionSigningKey))
  const kek = readKek(config.keygripKek)

  // Run last to first when the service stops or fails to start: the HTTP server, then the pool, then Redis.
  const cleanups = createCleanupStack()

  try {
    const redis = await connectRedis()
    cleanups.push(() => redis.close())

    const db = createDatabase({
      connectionString: config.databaseUrl,
      max: DATABASE_POOL_SIZE,
      applicationName: APPLICATION_NAME,
      onPoolError: reportPoolError
    })
    cleanups.push(() => db.destroy())

    // A service that cannot unwrap the signing keys refuses to boot: it would sign cookies its siblings cannot verify.
    const record = await readKeygrip(redis.client, keys, kek)
    const ring = createKeygripRing(record.keys)
    cleanups.push(() => {
      ring.stop()
      return Promise.resolve()
    })

    const deps: AppDeps = {
      db,
      redis: redis.client,
      keys,
      keygrip: new Keygrip(ring.materials, KEYGRIP_ALGORITHM),
      passwords: createPasswordHasher(),
      introspection: config.introspection,
      trustProxy: config.trustProxy
    }
    const { apollo, httpServer } = await createServer(deps)
    cleanups.push(() => apollo.stop())

    const port = await listen(httpServer, config)
    output.print(
      `Serving http://${config.host}:${String(port)}${ENDPOINT} (Keygrip key set version ${String(record.version)}).\n`
    )

    const watcher = watchKeygrip({
      client: redis.client,
      keys,
      kek,
      service: APPLICATION_NAME,
      intervalMs: keygripPollMs,
      version: record.version,
      onChange: (change) => {
        ring.use(change.keys)
      },
      onError: (error) => {
        logError('Signing key reload failed', error)
      }
    })
    cleanups.push(() => watcher.stop())

    // Last, once the service is up: a setup token printed for a service that then failed to listen would be a token for nothing.
    await announceSetupToken(deps, output)

    return {
      port,
      stop: async () => {
        const [failure] = await cleanups.release()
        if (failure !== undefined) throw failure
      }
    }
  } catch (error) {
    // The cause of the failed boot is what the caller needs: a cleanup that fails on top of it is logged, not thrown instead.
    for (const failure of await cleanups.release()) logError('Cleanup after a failed start failed', failure)
    throw error
  }
}
