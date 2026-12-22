import type { AddressInfo } from 'node:net'

import Keygrip from 'keygrip'
import { describe, expect, it, vi } from 'vitest'

import { createServer, ENDPOINT, MAX_RECURSIVE_SELECTIONS } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'

const deps = { keygrip: new Keygrip(['made-up']), introspection: true, trustProxy: false } as unknown as AppDeps

// src/index.mts owns the signals. Apollo's own handlers (installed unless NODE_ENV is `test`) would stop the server a second
// time behind its back, a stop that never answers, and then raise the signal again.
describe('createServer and the process signals', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('leaves %s to the entry point', async (signal) => {
    vi.stubEnv('NODE_ENV', 'development')

    const before = process.listenerCount(signal)
    const { apollo } = await createServer(deps)

    try {
      expect(process.listenerCount(signal)).toBe(before)
    } finally {
      await apollo.stop()
      vi.unstubAllEnvs()
    }
  })
})

// An alias runs a query or a login again, and each run is a database read or a bcrypt.
describe('createServer and the shape of an operation', () => {
  const post = async (query: string) => {
    const server = await createServer(deps)

    await new Promise<void>((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve))

    try {
      const url = `http://127.0.0.1:${String((server.httpServer.address() as AddressInfo).port)}${ENDPOINT}`
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query })
      })

      return { status: response.status, text: await response.text() }
    } finally {
      await server.apollo.stop()
    }
  }

  it.each([
    ['two aliases of setupStatus', '{ a: setupStatus { adminExists } b: setupStatus { adminExists } }'],
    ['a field and __typename', '{ __typename setupStatus { adminExists } }'],
    ['five hundred aliases', `{ ${Array.from({ length: 500 }, (_, i) => `a${i}: setupStatus { adminExists }`).join(' ')} }`]
  ])('refuses %s with 400, quoting nothing of it', async (_label, query) => {
    const answer = await post(query)

    expect(answer.status).toBe(400)
    expect(answer.text).not.toMatch(/setupStatus|adminExists/u)
  })

  it('refuses a document that makes more selections than the limit allows', async () => {
    const answer = await post(`{ setupStatus { ${'... { adminExists } '.repeat(MAX_RECURSIVE_SELECTIONS)}} }`)

    expect(MAX_RECURSIVE_SELECTIONS).toBe(100)
    expect(answer.status).toBe(400)
  })
})
