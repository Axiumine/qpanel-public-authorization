import type { EventEmitter } from 'node:events'

import { buildSentryOptions, withholdText, withoutSessionIntegrations } from '@axiumine/qpanel-common/observability/sentry'
import type * as Sentry from '@sentry/node'

import { logUncaught } from './log.mts'

/** How long a process about to exit waits for the Sentry events it still holds. */
export const FLUSH_TIMEOUT_MS = 2000

/** What starting Sentry takes of `@sentry/node`: `index.mts` hands in the SDK, a test its own. */
export type SentryApi = Pick<typeof Sentry, 'init' | 'httpIntegration' | 'onUnhandledRejectionIntegration'>

/**
 * Starts Sentry when the environment names a `DSN`, and does nothing otherwise. The options and the scrubber are
 * qpanel-common's; what reaches it is what `logError` and `logUncaught` report. `withholdText` of qpanel-common runs before the
 * scrubber on every error event, whoever captured it (this service, koa-utils' Redis client, the SDK's own handlers). ⚠️ **qPanel
 * is a credential vault, so no error text is sent** (parent ADR-028), and no session: neither one for a request nor the one of
 * the process.
 *
 * ⚠️ **The SDK prints nothing of what nothing caught.** Its rejection handler is told `mode: 'none'` (the other modes write the
 * reason and its stack to stderr), and its exception handler stays quiet because `watchUncaught` listens too. Ending the process
 * is `watchUncaught`'s: with the SDK's handlers alone, a `DSN` would leave a rejection swallowed.
 */
export function startSentry(env: NodeJS.ProcessEnv, sentry: SentryApi): void {
  const options = buildSentryOptions({ dsn: env['DSN'], environment: env['NODE_ENV'] }, sentry.httpIntegration)

  if (options === undefined) return

  const quietRejections = sentry.onUnhandledRejectionIntegration({ mode: 'none' })

  sentry.init({
    ...options,
    integrations: (defaults) => [...withoutSessionIntegrations(defaults), ...options.integrations, quietRejections],
    beforeSend: (event) => options.beforeSend(withholdText(event)),
    // No tracing: `SENTRY_TRACES_SAMPLE_RATE` alone would turn it on, and `withholdText` never reads a transaction.
    beforeSendTransaction: () => null
  })
}

export interface ExitDeps {
  /** `Sentry.flush`: resolves at once when Sentry was never started. */
  readonly flush: (timeout: number) => PromiseLike<boolean>
  readonly exit: (code: number) => void
}

/** Ends the process with `code`, after the events still held had `FLUSH_TIMEOUT_MS` to leave. */
export async function exitAfterFlush(code: number, { flush, exit }: ExitDeps): Promise<void> {
  try {
    await flush(FLUSH_TIMEOUT_MS)
  } finally {
    exit(code)
  }
}

/**
 * Takes over what nothing caught, on `emitter` (the process): an unhandled rejection and an uncaught exception each get one log
 * line and go to Sentry, then the process exits 1 after the flush, with a `DSN` or without. Call it before anything that can fail.
 */
export function watchUncaught(emitter: Pick<EventEmitter, 'on'>, deps: ExitDeps): void {
  const onUncaught = (error: unknown): void => {
    logUncaught(error)
    void exitAfterFlush(1, deps)
  }

  emitter.on('unhandledRejection', onUncaught)
  emitter.on('uncaughtException', onUncaught)
}
