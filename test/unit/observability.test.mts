import { throwErrorWrongUserInput } from '@axiumine/koa-utils/graphQL/throw/throwErrorWrongUserInput'
import * as Sentry from '@sentry/node'
import { scrubSentryEvent } from '@thedoctorweb_agency/qpanel-common/observability/sentry'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createServer } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'
import type { GraphQLContext } from '../../src/graphQLPublic/context.mts'
import { resolver } from '../../src/lib/graphql/resolver.mts'
import { logError } from '../../src/lib/log.mts'
import { exitAfterFlush, FLUSH_TIMEOUT_MS, type SentryApi, startSentry } from '../../src/lib/observability.mts'

const DSN = 'https://public@127.0.0.1:9/1'

/** A stand-in for the part of the SDK `startSentry` uses. */
function fakeSentry() {
  return {
    init: vi.fn(),
    httpIntegration: vi.fn(() => ({ name: 'Http' })),
    onUnhandledRejectionIntegration: vi.fn(() => ({ name: 'OnUnhandledRejection' }))
  }
}

describe('startSentry', () => {
  it.each([
    ['no DSN', {}],
    ['an empty DSN', { DSN: '', NODE_ENV: 'production' }]
  ])('does nothing with %s', (_label, env) => {
    const sentry = fakeSentry()

    startSentry(env, sentry as unknown as SentryApi)

    expect(sentry.init).not.toHaveBeenCalled()
    expect(sentry.httpIntegration).not.toHaveBeenCalled()
    expect(sentry.onUnhandledRejectionIntegration).not.toHaveBeenCalled()
  })

  it('initialises the SDK with the shared options of the DSN and the environment, and rejections that still end the process', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    expect(sentry.httpIntegration).toHaveBeenCalledExactlyOnceWith({ maxIncomingRequestBodySize: 'none' })
    expect(sentry.onUnhandledRejectionIntegration).toHaveBeenCalledExactlyOnceWith({ mode: 'strict' })
    expect(sentry.init).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        dsn: DSN,
        environment: 'staging',
        integrations: [{ name: 'Http' }, { name: 'OnUnhandledRejection' }],
        beforeSend: scrubSentryEvent,
        beforeSendTransaction: scrubSentryEvent,
        enableLogs: false,
        enableMetrics: false
      })
    )
  })
})

describe('exitAfterFlush', () => {
  it('waits two seconds at most for the events still held', () => {
    expect(FLUSH_TIMEOUT_MS).toBe(2000)
  })

  it('exits with the code only after the flush answered', async () => {
    let release: (sent: boolean) => void = () => undefined
    const flush = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        })
    )
    const exit = vi.fn()
    const exited = exitAfterFlush(0, { flush, exit })

    await new Promise((resolve) => setImmediate(resolve))
    expect(flush).toHaveBeenCalledExactlyOnceWith(2000)
    expect(exit).not.toHaveBeenCalled()
    release(true)
    await exited

    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('exits even when the flush fails', async () => {
    const exit = vi.fn()

    await expect(exitAfterFlush(1, { flush: () => Promise.reject(new Error('no transport')), exit })).rejects.toThrow(
      'no transport'
    )
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
  })
})

// The SDK itself, the real `beforeSend` and a transport that keeps the envelopes in memory: nothing leaves the process. The tests
// of this block run in order: the SDK is started once and stays.
describe('with the real SDK', () => {
  const processEvents = ['uncaughtException', 'unhandledRejection'] as const
  const before = new Map(processEvents.map((event) => [event, process.listeners(event)]))
  const envelopes: unknown[] = []
  const context = { client: { ip: null, userAgent: null } } as unknown as GraphQLContext
  const sdk: SentryApi = {
    init: (options) =>
      Sentry.init({
        ...options,
        transport: () => ({
          send: (envelope) => {
            envelopes.push(envelope)

            return Promise.resolve({})
          },
          flush: () => Promise.resolve(true)
        })
      }),
    httpIntegration: Sentry.httpIntegration,
    onUnhandledRejectionIntegration: Sentry.onUnhandledRejectionIntegration
  }

  /** The event items of every envelope sent so far. */
  async function sentEvents(): Promise<unknown[]> {
    await Sentry.flush(FLUSH_TIMEOUT_MS)

    return (envelopes as [unknown, [{ type: string }, unknown][]][]).flatMap(([, items]) =>
      items.filter(([header]) => header.type === 'event').map(([, event]) => event)
    )
  }

  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  // The SDK's process listeners go with the tests that needed them: its rejection handler ends the process it runs in.
  afterAll(async () => {
    await Sentry.close()
    for (const event of processEvents) {
      for (const listener of process.listeners(event)) {
        if (!before.get(event)?.includes(listener)) process.removeListener(event, listener)
      }
    }
    vi.restoreAllMocks()
  })

  it('starts nothing and sends nothing without a DSN', async () => {
    startSentry({ NODE_ENV: 'test' }, sdk)
    logError('Nobody receives this', new Error('boom'))

    expect(Sentry.getClient()).toBeUndefined()
    await expect(sentEvents()).resolves.toEqual([])
  })

  it('sends nothing for a refusal a resolver chose', async () => {
    startSentry({ DSN, NODE_ENV: 'test' }, sdk)
    const refuse = () => Promise.resolve().then(() => throwErrorWrongUserInput('Nope'))

    await expect(resolver(refuse)(undefined, {}, context)).rejects.toThrow('Bad Request')

    expect(Sentry.getClient()).toBeDefined()
    await expect(sentEvents()).resolves.toEqual([])
  })

  it('sends one scrubbed event for a failure a resolver masks', async () => {
    const run = () =>
      Promise.reject(new Error('redis://app:fake-pw@cache.test:6379 refused access:0f8fad5b-d9cb-469f-a165-70867728950e'))

    await expect(resolver(run)(undefined, {}, context)).rejects.toThrow('Internal Server Error')

    const events = await sentEvents()
    const sent = JSON.stringify(envelopes)

    expect(events).toHaveLength(1)
    expect(sent).toContain('redis://[Filtered]@cache.test:6379 refused')
    expect(sent).not.toContain('fake-pw')
    expect(sent).not.toContain('0f8fad5b-d9cb-469f-a165-70867728950e')
  })

  it('sends an error that reaches the Koa app only when its status is a server error', async () => {
    const { app, apollo } = await createServer({
      keygripKeys: ['made-up'],
      production: true,
      trustProxy: false
    } as unknown as AppDeps)
    const earlier = (await sentEvents()).length

    app.emit('error', Object.assign(new Error('a body that does not parse'), { status: 400 }))
    await expect(sentEvents()).resolves.toHaveLength(earlier)

    app.emit('error', new Error('a failure nobody expected'))
    await expect(sentEvents()).resolves.toHaveLength(earlier + 1)
    expect(JSON.stringify(envelopes)).not.toContain('does not parse')
    await apollo.stop()
  })
})
