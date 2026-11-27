import { throwErrorWrongUserInput } from '@axiumine/koa-utils/graphQL/throw/throwErrorWrongUserInput'
import { GraphQLError } from 'graphql'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { GraphQLContext } from '../../src/graphQLPublic/context.mts'
import { resolver } from '../../src/lib/graphql/resolver.mts'

const context = { client: { ip: null, userAgent: null } } as unknown as GraphQLContext

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolver', () => {
  it('hands the arguments and the context to the function and answers what it answers', async () => {
    const run = vi.fn((args: { a: number }) => Promise.resolve(args.a + 1))

    await expect(resolver(run)(undefined, { a: 1 }, context)).resolves.toBe(2)
    expect(run).toHaveBeenCalledExactlyOnceWith({ a: 1 }, context)
  })

  it('lets a GraphQLError through untouched, and does not log it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const chosen = new GraphQLError('Chosen', { extensions: { http: { status: 409 } } })

    await expect(resolver(() => Promise.reject(chosen))(undefined, {}, context)).rejects.toBe(chosen)
    expect(log).not.toHaveBeenCalled()
  })

  it('lets what a koa-utils throw helper throws through', async () => {
    const run = () => Promise.resolve().then(() => throwErrorWrongUserInput('Nope'))

    await expect(resolver(run)(undefined, {}, context)).rejects.toMatchObject({
      message: 'Bad Request',
      extensions: { http: { status: 400 }, description: 'Nope' }
    })
  })

  it('logs anything else and answers a plain 500 that quotes nothing of it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const run = () => Promise.reject(new Error('connect ECONNREFUSED 192.168.100.201:5432'))

    const failure: unknown = await resolver(run)(undefined, {}, context).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(GraphQLError)
    expect(failure).toMatchObject({ message: 'Internal Server Error', extensions: { http: { status: 500 } } })
    expect(JSON.stringify((failure as GraphQLError).extensions)).not.toContain('192.168')
    expect(log).toHaveBeenCalledExactlyOnceWith('GraphQL resolver failed: Error: connect ECONNREFUSED 192.168.100.201:5432')
  })
})
