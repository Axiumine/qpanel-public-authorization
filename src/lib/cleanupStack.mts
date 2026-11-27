/** What `start()` opens, closed in the opposite order: the HTTP server first, then the pool, then Redis. */
export interface CleanupStack {
  /** Registers something to close. It runs after everything registered later. */
  push(cleanup: () => Promise<void>): void
  /**
   * Runs every registered cleanup, the last registered first, and forgets them, so a second call does nothing. Never throws: a
   * cleanup that fails does not stop the others, and its failure is answered in the list, in the order they happened.
   */
  release(): Promise<unknown[]>
}

export function createCleanupStack(): CleanupStack {
  const cleanups: Array<() => Promise<void>> = []

  return {
    push: (cleanup) => {
      cleanups.push(cleanup)
    },
    release: async () => {
      const failures: unknown[] = []

      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          await cleanup()
        } catch (error) {
          failures.push(error)
        }
      }

      return failures
    }
  }
}
