// Property-based tests of what leaves the service when something goes wrong: nothing of what was thrown. Left out of the
// mutation run on purpose (vitest.mutation.config.mts).
import { STATUS_CODES } from 'node:http'

import * as fc from 'fast-check'
import { GraphQLError } from 'graphql'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GraphQLContext } from '../../src/graphQLPublic/context.mts'
import { resolver } from '../../src/lib/graphql/resolver.mts'
import { errorBody, errorStatus } from '../../src/lib/http/errors.mts'

// What a driver might quote: long random hex, which can be in an answer only if it was copied there.
const secret = fc.stringMatching(/^[0-9a-f]{24}$/)
const thrown = secret.chain((hidden) =>
  fc.record({
    hidden: fc.constant(hidden),
    value: fc.oneof(
      fc.constant(hidden),
      fc.constant(new Error(`connect failed: ${hidden}`)),
      fc.constant(Object.assign(new TypeError(hidden), { code: hidden, extensions: { description: hidden } })),
      fc.integer({ min: 0, max: 1000 }).map((status) => Object.assign(new Error(hidden), { status, body: hidden })),
      fc.anything().map((anything) => ({ anything, message: hidden, status: hidden })),
      fc.anything()
    )
  })
)

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolver, whatever its function throws', () => {
  it('answers one plain 500 that holds nothing of it', async () => {
    const context = {} as GraphQLContext
    const failing = (value: unknown) =>
      resolver(() => {
        throw value
      })(undefined, {}, context).then(
        () => {
          throw new Error('the resolver answered')
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(GraphQLError)
          return JSON.stringify((error as GraphQLError).toJSON())
        }
      )
    const plain = await failing(new Error('baseline'))

    await fc.assert(
      fc.property(thrown, async ({ value }) => {
        expect(await failing(value)).toBe(plain)
      })
    )
  })
})

describe('the error handler, whatever reached it', () => {
  it('answers a 4xx or 5xx status and its standard name, nothing else', async () => {
    await fc.assert(
      fc.property(thrown, ({ hidden, value }) => {
        const status = errorStatus(value)
        const body = errorBody(value)

        expect(Number.isInteger(status) && status >= 400 && status <= 599).toBe(true)
        expect(Object.keys(body)).toEqual(['message'])
        expect(Object.values(STATUS_CODES)).toContain(body.message)
        expect(JSON.stringify(body)).not.toContain(hidden)
      })
    )
  })
})
