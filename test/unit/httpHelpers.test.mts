import { describe, expect, it, vi } from 'vitest'

import { healthResponse } from '../../src/health.mts'
import { errorBody, errorStatus } from '../../src/lib/http/errors.mts'
import { describeError, logError } from '../../src/lib/log.mts'

describe('healthResponse', () => {
  it('says OK with the time it was asked', () => {
    expect(healthResponse(new Date('2026-11-27T10:20:30.456Z'))).toEqual({ status: 'OK', timestamp: '2026-11-27T10:20:30.456Z' })
  })

  it('defaults to now', () => {
    const before = Date.now()
    const { timestamp } = healthResponse()

    expect(Date.parse(timestamp)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(timestamp)).toBeLessThanOrEqual(Date.now())
  })
})

describe('errorStatus', () => {
  it.each([
    ['a client error', { status: 404 }, 404],
    ['the lowest client error', { status: 400 }, 400],
    ['the highest server error', { status: 599 }, 599],
    ['a payload that is too large', { status: 413 }, 413]
  ])('keeps the status of %s', (_label, error, expected) => {
    expect(errorStatus(error)).toBe(expected)
  })

  it.each([
    ['a status below 400', { status: 399 }],
    ['a status above 599', { status: 600 }],
    ['a status that is not a number', { status: '400' }],
    // `res.statusCode = 450.5` throws a RangeError, and `STATUS_CODES` has no name for it.
    ['a status with a fraction', { status: 450.5 }],
    ['a status that is NaN', { status: Number.NaN }],
    ['a status that is infinite', { status: Number.POSITIVE_INFINITY }],
    ['a status just above 400 that is not whole', { status: 400.0001 }],
    ['a status just below 599 that is not whole', { status: 598.9999 }],
    ['an error with no status', new Error('boom')],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'boom']
  ])('answers 500 for %s', (_label, error) => {
    expect(errorStatus(error)).toBe(500)
  })
})

describe('errorBody', () => {
  it('names the status and nothing the error said', () => {
    expect(errorBody({ status: 400, message: 'Unexpected token } in JSON at position 5: {"password":"hunter2"}' })).toEqual({
      message: 'Bad Request'
    })
    expect(errorBody({ status: 413 })).toEqual({ message: 'Payload Too Large' })
    expect(errorBody(new Error('connect ECONNREFUSED 192.0.2.201:5432'))).toEqual({ message: 'Internal Server Error' })
  })

  it('has a name for a status the standard list does not', () => {
    expect(errorBody({ status: 599 })).toEqual({ message: 'Internal Server Error' })
  })
})

describe('describeError and logError', () => {
  it('describes an Error by its name and message, and anything else without quoting it', () => {
    expect(describeError(new TypeError('bad'))).toBe('TypeError: bad')
    expect(describeError('a string with a secret in it')).toBe('a value that is not an Error was thrown')
    expect(describeError(undefined)).toBe('a value that is not an Error was thrown')
  })

  it('writes one line to stderr', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    logError('Doing a thing', new RangeError('too far'))

    expect(spy).toHaveBeenCalledExactlyOnceWith('Doing a thing: RangeError: too far')
    spy.mockRestore()
  })
})
