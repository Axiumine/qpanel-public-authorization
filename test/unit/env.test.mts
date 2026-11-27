import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { findUp, loadEnvFile, loadServiceEnv, requireVariable } from '../../src/env.mts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qpanel-env-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('findUp', () => {
  it('finds a file in the directory it starts from', () => {
    writeFileSync(join(root, 'marker'), '')

    expect(findUp('marker', root)).toBe(join(root, 'marker'))
  })

  it('finds the nearest file above the directory, and prefers the closer one', () => {
    const inner = join(root, 'a', 'b')
    mkdirSync(inner, { recursive: true })
    writeFileSync(join(root, 'marker'), '')
    writeFileSync(join(root, 'a', 'marker'), '')

    expect(findUp('marker', inner)).toBe(join(root, 'a', 'marker'))
  })

  it('answers undefined when no directory up to the root holds the file', () => {
    expect(findUp('qpanel-no-such-file-anywhere', root)).toBeUndefined()
  })
})

describe('loadEnvFile', () => {
  it('sets the variables the process does not have and answers their names, never their values', () => {
    const file = join(root, 'env')
    writeFileSync(file, 'ALPHA=one\nBETA="two words"\n')
    const env: NodeJS.ProcessEnv = {}

    expect(loadEnvFile(file, env)).toEqual(['ALPHA', 'BETA'])
    expect(env).toEqual({ ALPHA: 'one', BETA: 'two words' })
  })

  it('never overrides a value that is already set', () => {
    const file = join(root, 'env')
    writeFileSync(file, 'ALPHA=from-file\nBETA=from-file\n')
    const env: NodeJS.ProcessEnv = { ALPHA: 'exported' }

    expect(loadEnvFile(file, env)).toEqual(['BETA'])
    expect(env['ALPHA']).toBe('exported')
  })

  it('lets a file fill in a variable that is set but empty, and ignores an empty value in the file', () => {
    const file = join(root, 'env')
    writeFileSync(file, 'ALPHA=filled\nBETA=\n')
    const env: NodeJS.ProcessEnv = { ALPHA: '' }

    expect(loadEnvFile(file, env)).toEqual(['ALPHA'])
    expect(env).toEqual({ ALPHA: 'filled' })
  })

  it('treats a missing file as nothing to load', () => {
    expect(loadEnvFile(join(root, 'absent'), {})).toEqual([])
  })

  it('does not hide a file it cannot read', () => {
    expect(() => loadEnvFile(root, {})).toThrow(/EISDIR/)
  })
})

describe('loadServiceEnv', () => {
  it('loads the shared file and then the repo file, each found by walking up, and the shared one wins', () => {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    writeFileSync(join(root, '.env.shared'), 'SHARED=from-shared\nBOTH=shared\n')
    writeFileSync(join(repo, '.env'), 'OWN=from-own\nBOTH=own\n')
    const env: NodeJS.ProcessEnv = {}

    loadServiceEnv(repo, env)

    expect(env).toEqual({ SHARED: 'from-shared', BOTH: 'shared', OWN: 'from-own' })
  })

  it('does nothing when neither file exists', () => {
    const env: NodeJS.ProcessEnv = { KEPT: 'yes' }

    loadServiceEnv(root, env)

    expect(env).toEqual({ KEPT: 'yes' })
  })
})

describe('requireVariable', () => {
  it('answers the value', () => {
    expect(requireVariable({ NAME: 'value' }, 'NAME')).toBe('value')
  })

  it.each([
    ['absent', {}],
    ['empty', { NAME: '' }]
  ])('refuses a variable that is %s, naming it', (_label, env) => {
    expect(() => requireVariable(env, 'NAME')).toThrow(/^NAME is not set\. Put it in the environment/)
  })
})
