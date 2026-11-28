import { describe, expect, it, vi } from 'vitest'

import { createServer } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'

const deps = { keygripKeys: ['made-up'], production: false, trustProxy: false } as unknown as AppDeps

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
