import { loadServiceEnv } from './env.mts'
import { describeError } from './lib/log.mts'
import { start } from './start.mts'

// The process wiring, and nothing else: it loads the env files, starts the service and stops it on a signal. Everything it
// decides lives in start.mts, which is tested; this file is exempt from coverage and from mutation (coverage-exempt.txt).
loadServiceEnv(process.cwd())

try {
  const service = await start(process.env, { print: (text) => process.stdout.write(text) })

  const shutdown = (signal: string): void => {
    console.info(`${signal} received, shutting down.`)
    service.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(`Shutdown failed: ${describeError(error)}`)
        process.exit(1)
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
  console.error(`The service could not start: ${describeError(error)}`)
  process.exit(1)
}
