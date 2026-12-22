import type { KeygripWatchStore } from '@axiumine/qpanel-common/session/keygrip'
import type { OneShotStore } from '@axiumine/qpanel-common/session/oneShotTokens'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'

/**
 * Every Redis command this service issues, as the `qpanel-common` helpers declare them: sessions and their index, the
 * rate-limit counters (`incr`, `ttl`, `expire` are part of `SessionStore`), the one-shot tokens, the Keygrip record and the
 * holders hash its watch writes. The
 * cluster client of `@axiumine/koa-utils` fits as it is.
 */
export type RedisStore = SessionStore & OneShotStore & KeygripWatchStore

export interface RedisConnection {
  readonly client: RedisStore
  /** Closes the connection; closing one that is already closed is not an error. */
  close(): Promise<void>
}

/**
 * Connects through `@axiumine/koa-utils`' Redis client, whose variable names are fixed by koa-utils: `REDIS_IS_CLUSTER=1`,
 * the three root nodes `REDIS_DB1..3_HOST` / `_PORT`, `REDIS_USERNAME` and `REDIS_PASSWORD`.
 *
 * ⚠️ **The import is dynamic, and that is the point.** koa-utils builds its client from `process.env` the moment its module
 * is evaluated, so it must be evaluated after the env files are loaded (`index.mts`) and not before: a static import would
 * read the environment of a shell that has not loaded them yet. Node caches the module, so every later call gets the same
 * client.
 */
export async function connectRedis(): Promise<RedisConnection> {
  const { redisClient, RedisConnect, RedisDisconnect } = await import('@axiumine/koa-utils/dataSources/Redis')
  await RedisConnect()

  // The client is a cluster client typed as a union with the single-node one; the commands used here are the same on both.
  return { client: redisClient as unknown as RedisStore, close: RedisDisconnect }
}
