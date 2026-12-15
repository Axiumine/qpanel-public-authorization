import { describe, expect, it } from 'vitest'

import { loadConfig } from '../../src/config.mts'
import { TEST_SIGNING_KEY, TEST_VERIFY_KEY } from '../support/sessionKeys.mts'

/** A complete environment, with values no real datastore uses. */
function fullEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PORT: '4141',
    DATABASE_URL: 'postgres://qpanel_test_app:placeholder@db.invalid:5432/qpanel_test',
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'redis1.invalid',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'redis2.invalid',
    REDIS_DB2_PORT: '6379',
    REDIS_DB3_HOST: 'redis3.invalid',
    REDIS_DB3_PORT: '6379',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: 'placeholder',
    REDIS_KEY: 'qpanel_dev:',
    KEYGRIP_KEK: 'placeholder',
    SESSION_SIGNING_KEY: TEST_SIGNING_KEY,
    ...overrides
  }
}

describe('loadConfig', () => {
  it('reads a complete environment, with the loopback address and no proxy by default', () => {
    expect(loadConfig(fullEnv())).toStrictEqual({
      port: 4141,
      host: '127.0.0.1',
      introspection: false,
      databaseUrl: 'postgres://qpanel_test_app:placeholder@db.invalid:5432/qpanel_test',
      redisKey: 'qpanel_dev:',
      keygripKek: 'placeholder',
      sessionSigningKey: TEST_SIGNING_KEY,
      sessionVerifyKey: undefined,
      trustProxy: false
    })
  })

  it('reads SESSION_VERIFY_KEY as it is when it is set, and treats an empty one as unset', () => {
    expect(loadConfig(fullEnv({ SESSION_VERIFY_KEY: TEST_VERIFY_KEY })).sessionVerifyKey).toBe(TEST_VERIFY_KEY)
    expect(loadConfig(fullEnv({ SESSION_VERIFY_KEY: '' })).sessionVerifyKey).toBeUndefined()
  })

  it('reads the optional variables', () => {
    const config = loadConfig(fullEnv({ HOST: '0.0.0.0', NODE_ENV: 'production', TRUST_PROXY: '1' }))

    expect(config).toMatchObject({ host: '0.0.0.0', introspection: false, trustProxy: true })
  })

  // Introspection lists every operation and type: on for development and the tests, off for every other value and for none.
  it.each([
    ['development', true],
    ['test', true],
    ['production', false],
    ['staging', false],
    ['Production', false],
    ['TEST', false],
    ['', false],
    [undefined, false]
  ])('has introspection for NODE_ENV=%j: %s', (nodeEnv, introspection) => {
    expect(loadConfig(fullEnv({ NODE_ENV: nodeEnv })).introspection).toBe(introspection)
  })

  it('treats an empty HOST and an empty or 0 TRUST_PROXY as unset', () => {
    expect(loadConfig(fullEnv({ HOST: '', TRUST_PROXY: '' }))).toMatchObject({ host: '127.0.0.1', trustProxy: false })
    expect(loadConfig(fullEnv({ TRUST_PROXY: '0' })).trustProxy).toBe(false)
  })

  it('accepts port 0 and port 65535', () => {
    expect(loadConfig(fullEnv({ PORT: '0' })).port).toBe(0)
    expect(loadConfig(fullEnv({ PORT: '65535' })).port).toBe(65535)
  })

  it.each(['65536', '-1', '41.5', 'abc', '4141 ', '123456'])('refuses PORT=%s', (port) => {
    expect(() => loadConfig(fullEnv({ PORT: port }))).toThrow('PORT must be a whole number from 0 to 65535.')
  })

  it('refuses a TRUST_PROXY that is not 0 or 1', () => {
    expect(() => loadConfig(fullEnv({ TRUST_PROXY: 'true' }))).toThrow('TRUST_PROXY must be 0 or 1.')
  })

  it.each([undefined, '', '0', 'true'])('refuses REDIS_IS_CLUSTER=%s: qPanel talks to a cluster only', (value) => {
    const env = fullEnv()
    if (value === undefined) delete env['REDIS_IS_CLUSTER']
    else env['REDIS_IS_CLUSTER'] = value

    expect(() => loadConfig(env)).toThrow('REDIS_IS_CLUSTER must be 1: qPanel talks to a Redis cluster only.')
  })

  it.each([
    'PORT',
    'DATABASE_URL',
    'REDIS_KEY',
    'KEYGRIP_KEK',
    'SESSION_SIGNING_KEY',
    'REDIS_DB1_HOST',
    'REDIS_DB1_PORT',
    'REDIS_DB2_HOST',
    'REDIS_DB2_PORT',
    'REDIS_DB3_HOST',
    'REDIS_DB3_PORT',
    'REDIS_USERNAME',
    'REDIS_PASSWORD'
  ])('names %s when it is missing', (name) => {
    const env = fullEnv()
    delete env[name]

    expect(() => loadConfig(env)).toThrow(new RegExp(`^${name} is not set\\.`))
  })

  it('names SESSION_SIGNING_KEY when it is empty: the service that writes sessions cannot boot without it', () => {
    expect(() => loadConfig(fullEnv({ SESSION_SIGNING_KEY: '' }))).toThrow(/^SESSION_SIGNING_KEY is not set\./u)
  })

  it('never quotes a value in an error', () => {
    let message = ''
    try {
      loadConfig(fullEnv({ PORT: 'secret-looking-value' }))
    } catch (error) {
      message = (error as Error).message
    }

    expect(message).toBe('PORT must be a whole number from 0 to 65535.')
  })
})
