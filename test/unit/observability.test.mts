import { type ExecException, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { throwErrorWrongUserInput } from '@axiumine/koa-utils/graphQL/throw/throwErrorWrongUserInput'
import * as Sentry from '@sentry/node'
import Keygrip from 'keygrip'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { createServer } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'
import type { GraphQLContext } from '../../src/graphQLPublic/context.mts'
import { resolver } from '../../src/lib/graphql/resolver.mts'
import { logError, logUncaught } from '../../src/lib/log.mts'
import { exitAfterFlush, FLUSH_TIMEOUT_MS, type SentryApi, startSentry, watchUncaught } from '../../src/lib/observability.mts'

const DSN = 'https://public@127.0.0.1:9/1'

/** A stand-in for the part of the SDK `startSentry` uses. */
function fakeSentry() {
  return {
    init: vi.fn(),
    httpIntegration: vi.fn(() => ({ name: 'Http' })),
    onUnhandledRejectionIntegration: vi.fn(() => ({ name: 'OnUnhandledRejection' }))
  }
}

/** An error event that says things in every place text can sit. */
function talkativeEvent(): Sentry.ErrorEvent {
  return {
    type: undefined,
    environment: 'staging',
    message: 'Tr0ub4dor in a message',
    logentry: { message: 'Tr0ub4dor in a log entry' },
    extra: { __serialized__: { note: 'Tr0ub4dor in an object' } },
    breadcrumbs: [{ message: 'Tr0ub4dor in a breadcrumb' }],
    request: { url: 'https://host.test/x' },
    user: { id: 'Tr0ub4dor' },
    exception: {
      values: [
        { type: 'Error', value: 'Tr0ub4dor in the cause', stacktrace: { frames: [{ function: 'login', lineno: 3 }] } },
        { type: 'TypeError', value: 'Tr0ub4dor in the error' }
      ]
    }
  }
}

const SAID_NOTHING = {
  type: undefined,
  environment: 'staging',
  exception: {
    values: [
      { type: 'Error', value: '[Filtered]', stacktrace: { frames: [{ function: 'login', lineno: 3 }] } },
      { type: 'TypeError', value: '[Filtered]' }
    ]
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

  it('initialises the SDK with the shared options of the DSN and the environment, and a silent rejection handler', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    expect(sentry.httpIntegration).toHaveBeenCalledExactlyOnceWith({
      maxIncomingRequestBodySize: 'none',
      trackIncomingRequestsAsSessions: false
    })
    expect(sentry.onUnhandledRejectionIntegration).toHaveBeenCalledExactlyOnceWith({ mode: 'none' })
    expect(sentry.init).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        dsn: DSN,
        environment: 'staging',
        integrations: expect.any(Function),
        enableLogs: false,
        enableMetrics: false
      })
    )
  })

  it('keeps the shared integrations and the silent rejection handler, and drops the process session of the SDK', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    const [[options]] = sentry.init.mock.calls as unknown as [
      [{ integrations: (defaults: { name: string }[]) => { name: string }[] }]
    ]

    expect(options.integrations([{ name: 'ProcessSession' }, { name: 'Console' }])).toStrictEqual([
      { name: 'Console' },
      { name: 'Http' },
      { name: 'OnUnhandledRejection' }
    ])
  })
})

describe('what is sent', () => {
  it('has its text withheld and is then scrubbed', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    const [[options]] = sentry.init.mock.calls as unknown as [[{ beforeSend: (event: Sentry.ErrorEvent) => unknown }]]

    expect(options.beforeSend(talkativeEvent())).toStrictEqual(SAID_NOTHING)
  })

  it('is never a transaction', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    const [[options]] = sentry.init.mock.calls as unknown as [[{ beforeSendTransaction: (event: unknown) => unknown }]]

    expect(options.beforeSendTransaction({ type: 'transaction', transaction: 'POST /' })).toBeNull()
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

describe('logUncaught', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each<[string, unknown, string]>([
    ['a code', Object.assign(new RangeError('made-up text'), { code: 'ERR_MADE_UP' }), 'RangeError (ERR_MADE_UP)'],
    ['no code', new RangeError('made-up text', { cause: new Error('the cause') }), 'RangeError'],
    ['a code that is not text', Object.assign(new RangeError('made-up text'), { code: 7 }), 'RangeError'],
    ['no Error at all', 'made-up text', 'a value that is not an Error was thrown']
  ])('writes the name and the code alone of an error with %s', (_label, error, said) => {
    const written = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    logUncaught(error)

    expect(written.mock.calls).toEqual([[`Uncaught error: ${said}`]])
  })
})

describe('watchUncaught', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(['unhandledRejection', 'uncaughtException'])('logs, flushes and exits 1 on %s', async (event) => {
    const done: string[] = []
    vi.spyOn(console, 'error').mockImplementation((line: string) => {
      done.push(line)
    })
    const emitter = new EventEmitter()

    watchUncaught(emitter, {
      flush: (timeout) => {
        done.push(`flush ${String(timeout)}`)

        return Promise.resolve(true)
      },
      exit: (code) => {
        done.push(`exit ${String(code)}`)
      }
    })
    emitter.emit(event, new Error('boom'), 'the second argument Node adds')
    await new Promise((resolve) => setImmediate(resolve))

    expect(done).toEqual(['Uncaught error: Error', 'flush 2000', 'exit 1'])
  })
})

// A process of its own, wired as src/index.mts is (test/support/crashChild.mts), so that what answers is Node, the service and the
// SDK's own handlers together. Its events go to a collector on the loopback.
describe('an error nothing caught, in a process of its own', () => {
  const CHILD = fileURLToPath(new URL('../support/crashChild.mts', import.meta.url))
  const received: string[] = []
  const collector = createHttpServer((request, response) => {
    let body = ''

    request
      .setEncoding('utf8')
      .on('data', (chunk: string) => {
        body += chunk
      })
      .on('end', () => {
        received.push(body)
        response.end('{}')
      })
  })

  beforeAll(async () => {
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
  })

  afterAll(() => {
    collector.close()
  })

  /** Runs the child, which must end badly, and answers how. */
  const run = (failure: string, env: NodeJS.ProcessEnv) =>
    promisify(execFile)(process.execPath, ['--no-deprecation', CHILD, failure], { env, timeout: 20_000 }).then(
      () => {
        throw new Error('the child ended with exit 0')
      },
      (error: unknown) => {
        const { code, stdout, stderr } = error as ExecException

        return { code, stdout, stderr }
      }
    )

  it.each([
    ['rejection', 'without', 0],
    ['exception', 'without', 0],
    ['rejection', 'with', 1],
    ['exception', 'with', 1]
  ])('ends it with exit 1 and one line (%s, %s a DSN)', async (failure, dsn, events) => {
    const { port } = collector.address() as AddressInfo

    received.length = 0

    const ended = await run(failure, {
      NODE_ENV: 'test',
      ...(dsn === 'with' ? { DSN: `http://public@127.0.0.1:${String(port)}/1` } : {})
    })

    expect(ended).toEqual({ code: 1, stdout: '', stderr: 'Uncaught error: TypeError (ERR_MADE_UP)\n' })
    // The event left before the process did, and without a word of the error.
    expect(received.join('\n').split('{"type":"event"')).toHaveLength(events + 1)
    expect(received.join('\n')).not.toContain('Tr0ub4dor')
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
    // A release in the environment (a CI run has `GITHUB_SHA`) is what makes the SDK count every request as a session.
    vi.stubEnv('SENTRY_RELEASE', 'a-release-the-environment-names')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  // The SDK's process listeners go with the tests that needed them.
  afterAll(async () => {
    await Sentry.close()
    for (const event of processEvents) {
      for (const listener of process.listeners(event)) {
        if (!before.get(event)?.includes(listener)) process.removeListener(event, listener)
      }
    }
    vi.unstubAllEnvs()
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

  it('sends one event for a failure a resolver masks, with none of its text', async () => {
    const run = () => Promise.reject(new Error('the password Tr0ub4dor was refused for 0f8fad5b-d9cb-469f-a165-70867728950e'))

    await expect(resolver(run)(undefined, {}, context)).rejects.toThrow('Internal Server Error')

    const events = await sentEvents()
    const sent = JSON.stringify(envelopes)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ exception: { values: [{ type: 'Error', value: '[Filtered]' }] } })
    expect(sent).not.toContain('Tr0ub4dor')
    expect(sent).not.toContain('0f8fad5b-d9cb-469f-a165-70867728950e')
  })

  // ADR-028: errors and nothing else. A session is sent apart from the events, so it is the envelopes that are read.
  it('sends events alone for a served request: no session for it, none for the process', async () => {
    const service = createHttpServer((request, response) => {
      request.resume().on('end', () => response.end())
    })

    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve))

    try {
      await fetch(`http://127.0.0.1:${String((service.address() as AddressInfo).port)}/`, { method: 'POST', body: 'a body' })
    } finally {
      service.close()
    }

    await Sentry.flush(FLUSH_TIMEOUT_MS)

    const types = (envelopes as [unknown, [{ type: string }, unknown][]][]).flatMap(([, items]) =>
      items.map(([header]) => header.type)
    )

    // A client report is the SDK's count of what it dropped, by category: no text.
    expect(types).not.toEqual([])
    expect(types.filter((type) => type !== 'event' && type !== 'client_report')).toEqual([])
  })

  it('sends an error nothing caught', async () => {
    const earlier = (await sentEvents()).length

    logUncaught(new Error('thrown where nothing waited'))

    await expect(sentEvents()).resolves.toHaveLength(earlier + 1)
  })

  it('sends an error that reaches the Koa app only when its status is a server error', async () => {
    const { app, apollo } = await createServer({
      keygrip: new Keygrip(['made-up']),
      introspection: false,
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
