import * as Sentry from '@sentry/node'

import { loadServiceEnv } from './env.mts'
import { loadFromInfisical } from './infisical.mts'
import { logError } from './lib/log.mts'
import { exitAfterFlush, type ExitDeps, startSentry, watchUncaught } from './lib/observability.mts'
import { start } from './start.mts'

// The process wiring, and nothing else: it loads the env files and then Infisical, starts Sentry and the service, and stops
// it on a signal. Everything it decides lives in start.mts, infisical.mts and lib/, which are tested; this file is exempt
// from coverage and from mutation (coverage-exempt.txt).
const processExit: ExitDeps = { flush: Sentry.flush, exit: (status) => process.exit(status) }
const exit = (code: number): Promise<void> => exitAfterFlush(code, processExit)

// Before anything that can fail: what nothing catches ends the process the same way, with Sentry on or off.
watchUncaught(process, processExit)
loadServiceEnv(process.cwd())
// Then Infisical, when its settings are there: it fills what is still unset. A load that fails ends the process here.
await loadFromInfisical(process.env, fetch, (line) => {
  console.info(line)
}).catch((error: unknown) => {
  logError('The service could not start', error)
  return exit(1)
})
// Right after both, where `DSN` may come from, and before anything that can fail on its own.
startSentry(process.env, Sentry)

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
