import { existsSync, type PathLike, readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { parseEnv } from 'node:util'

/** The nearest `name` in `from` or any directory above it, the way direnv finds the nearest `.envrc`. */
export function findUp(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
    if (dir === parse(dir).root) return undefined
  }
}

/**
 * Loads one dotenv file into `env` the way the workspace layer does (`envrc` at the workspace root): a value that is
 * already set and not empty wins, and an empty value in the file never shadows anything. Returns the NAMES it set, never
 * a value, so a caller can report what it did without printing a secret. A missing file is not an error: CI and systemd
 * set the variables directly and have no file at all.
 */
export function loadEnvFile(path: PathLike, env: NodeJS.ProcessEnv = process.env): string[] {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  const applied: string[] = []
  for (const [name, value] of Object.entries(parseEnv(content))) {
    if (value === '' || (env[name] ?? '') !== '') continue
    env[name] = value
    applied.push(name)
  }
  return applied
}

/**
 * Loads the workspace's shared env file (`.env.shared`) and then this repo's own (`.env`), each found by walking up from
 * `from`, and never overrides a value that is already exported (direnv, systemd, CI). For a run from a plain shell: under
 * direnv, systemd or CI the variables are in the process already and no file is read.
 */
export function loadServiceEnv(from: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const name of ['.env.shared', '.env']) {
    const file = findUp(name, from)
    if (file !== undefined) loadEnvFile(file, env)
  }
}

/**
 * The value of a variable the service cannot run without. The message names the variable and never quotes its value, and
 * an empty value counts as not set.
 */
export function requireVariable(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set. Put it in the environment (direnv, systemd) or in an env file (template: env.example).`)
  }
  return value
}
