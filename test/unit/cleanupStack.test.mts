import { describe, expect, it } from 'vitest'

import { createCleanupStack } from '../../src/lib/cleanupStack.mts'

describe('createCleanupStack', () => {
  it('runs the cleanups last to first, each after the one before has finished', async () => {
    const events: string[] = []
    const stack = createCleanupStack()
    for (const name of ['redis', 'pool', 'server']) {
      stack.push(async () => {
        events.push(`${name} start`)
        await Promise.resolve()
        events.push(`${name} end`)
      })
    }

    expect(await stack.release()).toEqual([])

    expect(events).toEqual(['server start', 'server end', 'pool start', 'pool end', 'redis start', 'redis end'])
  })

  it('runs them once: a second release does nothing', async () => {
    let runs = 0
    const stack = createCleanupStack()
    stack.push(() => {
      runs++
      return Promise.resolve()
    })

    await stack.release()
    await stack.release()

    expect(runs).toBe(1)
  })

  it('has nothing to do when nothing was pushed', async () => {
    expect(await createCleanupStack().release()).toEqual([])
  })

  it('runs the rest when one fails, and answers every failure in order without throwing', async () => {
    const events: string[] = []
    const first = new Error('first')
    const second = new Error('second')
    const stack = createCleanupStack()
    stack.push(() => {
      events.push('c')
      return Promise.reject(second)
    })
    stack.push(() => {
      events.push('b')
      return Promise.resolve()
    })
    stack.push(() => {
      events.push('a')
      return Promise.reject(first)
    })

    expect(await stack.release()).toEqual([first, second])
    expect(events).toEqual(['a', 'b', 'c'])
  })
})
