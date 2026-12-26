import { afterEach, describe, expect, it, vi } from 'vitest'

// The script `yarn test:mutation` ends with runs when it is imported. mutationInfra.test.mts runs it as a process against real
// reports; a coverage report does not see into that process, so here it is imported, with `main` faked.
const main = vi.hoisted(() => vi.fn<(args: string[]) => number>())

vi.mock('../../scripts/mutation-infra.mjs', () => ({ main }))

describe('mutation-infra-check.mjs', () => {
  const { argv, exitCode } = process

  afterEach(() => {
    process.argv = argv
    process.exitCode = exitCode
    main.mockReset()
    vi.resetModules()
  })

  it.each([0, 1])('hands main the arguments after its own name, and exits with its answer, %i', async (code) => {
    main.mockReturnValue(code)
    process.argv = ['node', 'mutation-infra-check.mjs', 'first.json', 'second']

    await import('../../scripts/mutation-infra-check.mjs')

    expect(main).toHaveBeenCalledExactlyOnceWith(['first.json', 'second'])
    expect(process.exitCode).toBe(code)
  })
})
