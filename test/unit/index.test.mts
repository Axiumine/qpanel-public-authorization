import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FLUSH_TIMEOUT_MS } from '../../src/lib/observability.mts'

// src/index.mts runs when it is imported, so each test sets the fakes up and then imports it afresh. Everything it wires is
// faked except `exitAfterFlush`: how the process ends is what these tests are about.
const wiring = vi.hoisted(() => ({
  flush: vi.fn<(timeout: number) => Promise<boolean>>(),
  watchUncaught: vi.fn(),
  loadServiceEnv: vi.fn(),
  loadFromInfisical: vi.fn(),
  startSentry: vi.fn(),
  start: vi.fn(),
  stop: vi.fn<() => Promise<void>>(),
  logError: vi.fn()
}))

vi.mock('@sentry/node', () => ({ flush: wiring.flush }))
vi.mock('../../src/env.mts', () => ({ loadServiceEnv: wiring.loadServiceEnv }))
vi.mock('../../src/infisical.mts', () => ({ loadFromInfisical: wiring.loadFromInfisical }))
vi.mock('../../src/lib/log.mts', () => ({ logError: wiring.logError, logUncaught: vi.fn() }))
vi.mock('../../src/lib/observability.mts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/observability.mts')>()),
  startSentry: wiring.startSentry,
  watchUncaught: wiring.watchUncaught
}))
vi.mock('../../src/start.mts', () => ({ start: wiring.start }))

type Signal = 'SIGTERM' | 'SIGINT'

const SIGNALS: readonly Signal[] = ['SIGTERM', 'SIGINT']

/** The listeners the process had before the test: the runner's own, which the tests leave alone. */
const listenersOf = (signal: Signal) => process.rawListeners(signal) as unknown as (() => void)[]
const before = new Map(SIGNALS.map((signal) => [signal, listenersOf(signal)]))
const added = (signal: Signal) => listenersOf(signal).filter((listener) => !before.get(signal)?.includes(listener))

const boot = async (): Promise<void> => {
  await import('../../src/index.mts')
}

const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0] ?? Number.NaN

let exit: ReturnType<typeof vi.fn<(code?: number | string | null) => void>>
let info: ReturnType<typeof vi.fn<(line: string) => void>>

beforeEach(() => {
  vi.resetAllMocks()
  vi.resetModules()
  wiring.flush.mockResolvedValue(true)
  wiring.loadFromInfisical.mockResolvedValue(undefined)
  wiring.stop.mockResolvedValue()
  wiring.start.mockResolvedValue({ port: 4141, stop: wiring.stop })
  exit = vi.fn<(code?: number | string | null) => void>()
  info = vi.fn<(line: string) => void>()
  vi.spyOn(process, 'exit').mockImplementation(exit as unknown as typeof process.exit)
  vi.spyOn(console, 'info').mockImplementation(info)
})

afterEach(() => {
  for (const signal of SIGNALS) {
    for (const listener of added(signal)) process.removeListener(signal, listener)
  }
  vi.restoreAllMocks()
})

describe('the process wiring, a start', () => {
  it('watches what nothing catches, then loads the env files, Infisical, Sentry and the service, in this order', async () => {
    await boot()

    expect(wiring.watchUncaught).toHaveBeenCalledOnce()
    expect(wiring.watchUncaught.mock.calls[0]?.[0]).toBe(process)
    expect(wiring.loadServiceEnv).toHaveBeenCalledExactlyOnceWith(process.cwd())
    expect(wiring.loadFromInfisical).toHaveBeenCalledOnce()
    expect(wiring.loadFromInfisical.mock.calls[0]?.[0]).toBe(process.env)
    expect(wiring.loadFromInfisical.mock.calls[0]?.[1]).toBe(fetch)
    expect(wiring.startSentry).toHaveBeenCalledOnce()
    expect(wiring.startSentry.mock.calls[0]?.[0]).toBe(process.env)
    expect(wiring.startSentry.mock.calls[0]?.[1]).toMatchObject({ flush: wiring.flush })
    expect(wiring.start).toHaveBeenCalledOnce()
    expect(wiring.start.mock.calls[0]?.[0]).toBe(process.env)

    const steps = [wiring.watchUncaught, wiring.loadServiceEnv, wiring.loadFromInfisical, wiring.startSentry, wiring.start]
    const ran = steps.map(order)
    expect(ran).toEqual([...ran].sort((a, b) => a - b))
    expect(exit).not.toHaveBeenCalled()
    expect(wiring.logError).not.toHaveBeenCalled()
  })

  it("hands watchUncaught Sentry's flush and the exit of the process", async () => {
    await boot()

    const deps = wiring.watchUncaught.mock.calls[0]?.[1] as { flush: unknown; exit: (code: number) => void }
    expect(deps.flush).toBe(wiring.flush)

    deps.exit(7)

    expect(exit).toHaveBeenCalledExactlyOnceWith(7)
  })

  it("logs what Infisical prints, and writes the service's own text to stdout", async () => {
    await boot()
    const printLine = wiring.loadFromInfisical.mock.calls[0]?.[2] as (line: string) => void
    const output = wiring.start.mock.calls[0]?.[1] as { print: (text: string) => void }

    printLine('Infisical set 2 names.')

    expect(info).toHaveBeenCalledExactlyOnceWith('Infisical set 2 names.')

    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    output.print('the setup banner\n')
    const written = [...write.mock.calls]
    write.mockRestore()

    expect(written).toEqual([['the setup banner\n']])
  })
})

describe('the process wiring, a start that fails', () => {
  it('ends the process with 1 when Infisical fails, before Sentry or the service', async () => {
    const failure = new Error('the folder is not readable')
    wiring.loadFromInfisical.mockRejectedValue(failure)
    // The real `exit` never returns: a throw stands for it, so that nothing after it runs here either.
    exit.mockImplementation(() => {
      throw new Error('the process ended')
    })

    await expect(boot()).rejects.toThrow('the process ended')

    expect(wiring.logError).toHaveBeenCalledExactlyOnceWith('The service could not start', failure)
    expect(wiring.flush).toHaveBeenCalledExactlyOnceWith(FLUSH_TIMEOUT_MS)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(order(wiring.flush)).toBeLessThan(order(exit))
    expect(wiring.startSentry).not.toHaveBeenCalled()
    expect(wiring.start).not.toHaveBeenCalled()
  })

  it('reports a service that does not start, exits 1 and waits for no signal', async () => {
    const failure = new Error('the port is taken')
    wiring.start.mockRejectedValue(failure)

    await boot()

    expect(wiring.logError).toHaveBeenCalledExactlyOnceWith('The service could not start', failure)
    expect(wiring.flush).toHaveBeenCalledExactlyOnceWith(FLUSH_TIMEOUT_MS)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(SIGNALS.flatMap(added)).toEqual([])
  })
})

describe('the process wiring, a signal', () => {
  it.each(SIGNALS)('on %s stops the service, and only then exits 0', async (signal) => {
    const stopping = Promise.withResolvers<void>()
    wiring.stop.mockReturnValue(stopping.promise)
    await boot()
    const listeners = added(signal)
    expect(listeners).toHaveLength(1)

    listeners[0]?.()

    expect(info).toHaveBeenCalledExactlyOnceWith(`${signal} received, shutting down.`)
    expect(wiring.stop).toHaveBeenCalledOnce()
    // Registered with `once`: a second signal finds nothing to stop the service twice.
    expect(added(signal)).toEqual([])
    expect(exit).not.toHaveBeenCalled()

    stopping.resolve()

    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0))
    expect(wiring.flush).toHaveBeenCalledExactlyOnceWith(FLUSH_TIMEOUT_MS)
    expect(wiring.logError).not.toHaveBeenCalled()
  })

  it.each(SIGNALS)('on %s reports a shutdown that fails and exits 1', async (signal) => {
    const failure = new Error('the pool did not close')
    wiring.stop.mockRejectedValue(failure)
    await boot()

    added(signal)[0]?.()

    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1))
    expect(wiring.logError).toHaveBeenCalledExactlyOnceWith('Shutdown failed', failure)
  })
})
