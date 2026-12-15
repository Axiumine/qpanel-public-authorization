import { requireVariable } from './env.mts'

/** The variables `@axiumine/koa-utils`' Redis client reads by itself at import time, so the service only checks that they are there. */
const REDIS_VARIABLES = [
  'REDIS_DB1_HOST',
  'REDIS_DB1_PORT',
  'REDIS_DB2_HOST',
  'REDIS_DB2_PORT',
  'REDIS_DB3_HOST',
  'REDIS_DB3_PORT',
  'REDIS_USERNAME',
  'REDIS_PASSWORD'
] as const

/** What the service is configured with, read once at boot. */
export interface Config {
  /** The port to listen on; `0` asks the system for a free one (the tests). */
  readonly port: number
  /** The address to listen on. Loopback unless `HOST` says otherwise: nginx, on the same host, is what reaches this service. */
  readonly host: string
  /** `NODE_ENV` is `development` or `test`: introspection, and hints about the schema in an error. Any other value, or none: neither. */
  readonly introspection: boolean
  /** `DATABASE_URL`: the `qpanel_<env>_app` role. ⚠️ Holds the password: it goes to the pool and nowhere else. */
  readonly databaseUrl: string
  /** `REDIS_KEY`: `qpanel_<env>:`, the prefix of every key, validated by `createKeyspace`. */
  readonly redisKey: string
  /** `KEYGRIP_KEK`, still encoded: `readKek` decodes it. ⚠️ A secret. */
  readonly keygripKek: string
  /** `SESSION_SIGNING_KEY`: base64 of 32 bytes, the key that signs the sessions this service creates (ADR-053). ⚠️ A secret. */
  readonly sessionSigningKey: string
  /** `SESSION_VERIFY_KEY`, when the environment holds it: the public key the readers are given. Checked against the signing key at boot. */
  readonly sessionVerifyKey: string | undefined
  /** `TRUST_PROXY=1`: the address of a request is the last `X-Forwarded-For` entry (the one nginx adds). */
  readonly trustProxy: boolean
}

function parsePort(value: string): number {
  const port = Number(value)
  if (!/^\d{1,5}$/.test(value) || port > 65535) {
    throw new Error('PORT must be a whole number from 0 to 65535.')
  }
  return port
}

function parseFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name] ?? ''
  if (value !== '' && value !== '0' && value !== '1') {
    throw new Error(`${name} must be 0 or 1.`)
  }
  return value === '1'
}

/**
 * Reads and checks the configuration. Every message names the variable and none quotes a value: the configuration holds the
 * database password, the Redis password and the Keygrip key-encryption key.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  if (env['REDIS_IS_CLUSTER'] !== '1') {
    throw new Error('REDIS_IS_CLUSTER must be 1: qPanel talks to a Redis cluster only.')
  }
  for (const name of REDIS_VARIABLES) requireVariable(env, name)

  return {
    port: parsePort(requireVariable(env, 'PORT')),
    host: env['HOST'] === undefined || env['HOST'] === '' ? '127.0.0.1' : env['HOST'],
    introspection: env['NODE_ENV'] === 'development' || env['NODE_ENV'] === 'test',
    databaseUrl: requireVariable(env, 'DATABASE_URL'),
    redisKey: requireVariable(env, 'REDIS_KEY'),
    keygripKek: requireVariable(env, 'KEYGRIP_KEK'),
    sessionSigningKey: requireVariable(env, 'SESSION_SIGNING_KEY'),
    sessionVerifyKey:
      env['SESSION_VERIFY_KEY'] === undefined || env['SESSION_VERIFY_KEY'] === '' ? undefined : env['SESSION_VERIFY_KEY'],
    trustProxy: parseFlag(env, 'TRUST_PROXY')
  }
}
