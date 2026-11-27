import { loadServiceEnv } from '../../src/env.mts'

let loaded = false

/**
 * Loads the workspace's shared env file and this repo's own one the way the service does (`loadServiceEnv`), and never
 * overrides anything already exported. They are found by walking up from the working directory, so it works from the repo
 * root and from Stryker's sandbox below it. In CI there is no file and the job exports the variables instead. Values are never
 * printed.
 */
export function loadTestEnv(): void {
  if (loaded) return
  loaded = true

  loadServiceEnv(process.cwd())
}

/** The value of a variable the integration tests cannot run without. Names the variable, never its value. */
export function requireEnv(name: string): string {
  loadTestEnv()
  const value = process.env[name]

  if (value === undefined || value === '') {
    throw new Error(
      `${name} is not set: the integration tests need the qpanel_test database and the qpanel_dev Redis user (see env.example).`
    )
  }

  return value
}
