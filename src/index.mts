import * as Sentry from '@sentry/node'

import { loadServiceEnv } from './env.mts'
import { logError } from './lib/log.mts'
import { exitAfterFlush, type ExitDeps, startSentry, watchUncaught } from './lib/observability.mts'
import { start } from './start.mts'

// The process wiring, and nothing else: it loads the env files, starts Sentry and the service, and stops it on a signal.
// Everything it decides lives in start.mts and lib/, which are tested; this file is exempt from coverage and from mutation
// (coverage-exempt.txt).
const processExit: ExitDeps = { flush: Sentry.flush, exit: (status) => process.exit(status) }

// Before anything that can fail: what nothing catches ends the process the same way, with Sentry on or off.
watchUncaught(process, processExit)
loadServiceEnv(process.cwd())
// Right after the env files, where `DSN` may come from, and before anything that can fail on its own.
startSentry(process.env, Sentry)

const exit = (code: number): Promise<void> => exitAfterFlush(code, processExit)

try {
  const service = await start(process.env, { print: (text) => process.stdout.write(text) })

  const shutdown = (signal: string): void => {
    console.info(`${signal} received, shutting down.`)
    service.stop().then(
      () => exit(0),
      (error: unknown) => {
        logError('Shutdown failed', error)
        return exit(1)
      }
    )
  }
  process.once('SIGTERM', () => {
    shutdown('SIGTERM')
  })
  process.once('SIGINT', () => {
    shutdown('SIGINT')
  })
} catch (error) {
  logError('The service could not start', error)
  await exit(1)
}
