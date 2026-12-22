import type { Database } from '@axiumine/qpanel-common/db/schema'
import type { SigningKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import type Keygrip from 'keygrip'
import type { Kysely } from 'kysely'

import type { PasswordHasher } from './lib/auth/password.mts'
import type { RedisStore } from './redis.mts'

/**
 * What the server is built from. Everything the resolvers touch arrives here, so a test builds the same server over its own
 * database, its own Redis prefix and its own signing keys, and `start.mts` builds it over the real ones.
 */
export interface AppDeps {
  /** The `qpanel_<env>_app` role: data access and no DDL. */
  readonly db: Kysely<Database>
  readonly redis: RedisStore
  /** Every Redis key of this environment, built from `REDIS_KEY`. A key is never built by hand. */
  readonly keys: SigningKeyspace
  /** The Keygrip that signs the refresh cookie. One instance for the life of the service: a reload replaces its keys. */
  readonly keygrip: Keygrip
  /** bcrypt at 14 rounds in the service; a test passes a cheaper one. */
  readonly passwords: PasswordHasher
  /** `NODE_ENV` is `development` or `test`: introspection on, schema details in an error. Otherwise both are off. */
  readonly introspection: boolean
  readonly trustProxy: boolean
}
