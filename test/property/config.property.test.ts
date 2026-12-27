// Property-based tests of the environment as the service reads it: a configuration or a refusal, and a refusal never quotes a
// value. Left out of the mutation run on purpose (vitest.mutation.config.mts).
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type Config, loadConfig } from '../../src/config.mts'

// Long random hex, so that finding one in a message can only mean it was quoted.
const secret = fc.stringMatching(/^[0-9a-f]{24}$/)

const NAMES = [
  'REDIS_IS_CLUSTER',
  'REDIS_DB1_HOST',
  'REDIS_DB1_PORT',
  'REDIS_DB2_HOST',
  'REDIS_DB2_PORT',
  'REDIS_DB3_HOST',
  'REDIS_DB3_PORT',
  'REDIS_USERNAME',
  'REDIS_PASSWORD',
  'PORT',
  'HOST',
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_KEY',
  'KEYGRIP_KEK',
  'SESSION_SIGNING_KEY',
  'SESSION_VERIFY_KEY',
  'TRUST_PROXY'
]

const odd = fc.oneof(
  fc.constantFrom('', '0', '1', '4141', '65535', '65536', '-1', ' 80', '80 ', '0x50', '1e3', '８０', 'true', 'production'),
  secret,
  fc.string({ unit: 'binary', maxLength: 12 })
)

// Everything set to something that passes, then some of it replaced or taken away.
const good: Record<string, string> = Object.fromEntries(NAMES.map((name) => [name, `0${'a'.repeat(23)}`]))
Object.assign(good, { REDIS_IS_CLUSTER: '1', PORT: '4141', TRUST_PROXY: '0' })
const environment = fc
  .tuple(secret, fc.dictionary(fc.constantFrom(...NAMES), fc.option(odd, { nil: undefined }), { maxKeys: 4 }))
  .map(([mark, changes]): NodeJS.ProcessEnv => ({ ...good, DATABASE_URL: mark, REDIS_PASSWORD: `p${mark}`, ...changes }))

describe('loadConfig, for any environment', () => {
  it('answers a usable port and flags, or throws an Error that quotes no value', async () => {
    await fc.assert(
      fc.property(environment, (env) => {
        let config: Config
        try {
          config = loadConfig(env)
        } catch (error) {
          expect(error).toBeInstanceOf(Error)
          for (const value of Object.values(env)) {
            if (value !== undefined && value.length >= 24) expect((error as Error).message).not.toContain(value)
          }
          return
        }

        expect(Number.isInteger(config.port) && config.port >= 0 && config.port <= 65535).toBe(true)
        expect(config.host).not.toBe('')
        expect(['', '0', '1', undefined]).toContain(env['TRUST_PROXY'])
        expect(config.trustProxy).toBe(env['TRUST_PROXY'] === '1')
        expect(config.sessionSigningKey).toBe(env['SESSION_SIGNING_KEY'])
        expect(config.sessionVerifyKey).toBe(env['SESSION_VERIFY_KEY'] === '' ? undefined : env['SESSION_VERIFY_KEY'])
      })
    )
  })
})
