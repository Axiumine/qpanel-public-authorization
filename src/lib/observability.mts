import type * as Sentry from '@sentry/node'
import { buildSentryOptions } from '@thedoctorweb_agency/qpanel-common/observability/sentry'

/** How long a process about to exit waits for the Sentry events it still holds. */
export const FLUSH_TIMEOUT_MS = 2000

/** What starting Sentry takes of `@sentry/node`: `index.mts` hands in the SDK, a test its own. */
export type SentryApi = Pick<typeof Sentry, 'init' | 'httpIntegration' | 'onUnhandledRejectionIntegration'>

/**
 * Starts Sentry when the environment names a `DSN`, and does nothing otherwise. The options and the scrubber are
 * qpanel-common's; what reaches it is what `logError` logs, and an exception nothing caught.
 *
 * ⚠️ **An unhandled rejection still ends the process** (`mode: 'strict'`). The SDK listens for it, and a listener is what stops
 * Node from ending the process: with the default mode a service with a `DSN` would carry on where the same service without one
 * stops. In `strict` it prints the reason, sends it and exits 1.
 */
export function startSentry(env: NodeJS.ProcessEnv, sentry: SentryApi): void {
  const options = buildSentryOptions({ dsn: env['DSN'], environment: env['NODE_ENV'] }, sentry.httpIntegration)

  if (options === undefined) return

  const fatalRejections = sentry.onUnhandledRejectionIntegration({ mode: 'strict' })

  sentry.init({ ...options, integrations: [...options.integrations, fatalRejections] })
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
