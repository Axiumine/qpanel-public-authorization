import { describe, expect, it } from 'vitest'

import {
  checkPassword,
  EMAIL_MAX_LENGTH,
  normalizeEmail,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_CLASSES,
  PASSWORD_MIN_LENGTH
} from '../../src/lib/auth/credentials.mts'

describe('normalizeEmail', () => {
  it.each([
    ['an ordinary address', 'owner@example.com', 'owner@example.com'],
    ['capitals', 'Owner@Example.COM', 'owner@example.com'],
    ['surrounding whitespace', '  owner@example.com \n', 'owner@example.com'],
    ['a plus tag and a subdomain', 'first.last+tag@mail.example.co.uk', 'first.last+tag@mail.example.co.uk']
  ])('accepts %s', (_label, raw, expected) => {
    expect(normalizeEmail(raw)).toBe(expected)
  })

  it.each([
    ['an empty string', ''],
    ['no @', 'owner.example.com'],
    ['two @', 'a@b@example.com'],
    ['an empty name', '@example.com'],
    ['an empty domain', 'owner@'],
    ['a domain with no dot', 'owner@localhost'],
    ['a domain starting with a dot', 'owner@.com'],
    ['a domain ending with a dot', 'owner@example.'],
    ['whitespace inside', 'own er@example.com'],
    ['a tab inside', 'owner@exam\tple.com'],
    ['whitespace after the domain', 'owner@example.com x'],
    ['an @ after the domain', 'owner@example.com@']
  ])('refuses %s', (_label, raw) => {
    expect(normalizeEmail(raw)).toBeNull()
  })

  it('accepts an address of exactly 254 characters and refuses 255', () => {
    const domain = '@example.com'
    const longest = `${'a'.repeat(EMAIL_MAX_LENGTH - domain.length)}${domain}`

    expect(longest).toHaveLength(EMAIL_MAX_LENGTH)
    expect(normalizeEmail(longest)).toBe(longest)
    expect(normalizeEmail(`a${longest}`)).toBeNull()
  })
})

describe('the password policy', () => {
  const email = 'owner@example.com'
  const GOOD = 'Tr0ub4dor&3xyz'

  it('states its numbers', () => {
    expect([PASSWORD_MIN_LENGTH, PASSWORD_MAX_BYTES, PASSWORD_MIN_CLASSES]).toEqual([12, 72, 3])
  })

  it('accepts a password that follows every rule', () => {
    expect(checkPassword(GOOD, email)).toBeNull()
  })

  it('wants at least 12 characters, and counts a character, not a byte', () => {
    expect(checkPassword('Abcdefgh1!x', email)).toBe('The password must be at least 12 characters long.')
    expect(checkPassword('Abcdefgh1!xy', email)).toBeNull()
    // Twelve characters, thirty-four bytes: the emoji is one character.
    expect(checkPassword('Abcdefgh1!😀', email)).toBe('The password must be at least 12 characters long.')
    expect(checkPassword('Abcdefgh1!😀😀', email)).toBeNull()
  })

  it('wants at most 72 bytes, the most bcrypt reads', () => {
    const base = 'Abcdefgh1!'
    const atTheLimit = base + 'x'.repeat(PASSWORD_MAX_BYTES - base.length)

    expect(checkPassword(atTheLimit, email)).toBeNull()
    expect(checkPassword(`${atTheLimit}x`, email)).toBe(
      'The password must be at most 72 bytes long (about 72 letters and digits).'
    )
    // 18 four-byte characters are 72 bytes; one more is 76.
    expect(checkPassword(`Abc1${'😀'.repeat(17)}`, email)).toBeNull()
    expect(checkPassword(`Abc1${'😀'.repeat(18)}`, email)).toContain('at most 72 bytes')
  })

  it.each([
    ['only lower-case letters', 'abcdefghijklmn'],
    ['only upper-case letters', 'ABCDEFGHIJKLMN'],
    ['only digits', '12345678901234'],
    ['only symbols', '!@#$%^&*()_+-='],
    ['lower-case and upper-case letters', 'abcdefGHIJKLMN'],
    ['lower-case letters and digits', 'abcdefghij12345'],
    ['upper-case letters and digits', 'ABCDEFGHIJ12345'],
    ['lower-case letters and symbols', 'abcdefghij!@#$%'],
    ['digits and symbols', '12345678!@#$%^']
  ])('refuses a password of %s', (_label, password) => {
    expect(checkPassword(password, email)).toBe(
      'The password must mix at least three of: lower-case letters, upper-case letters, digits and symbols.'
    )
  })

  it.each([
    ['lower-case, upper-case and digits', 'abcdefGHIJ1234'],
    ['lower-case, upper-case and symbols', 'abcdefGHIJ!@#$'],
    ['lower-case, digits and symbols', 'abcdefghij12!@'],
    ['upper-case, digits and symbols', 'ABCDEFGHIJ12!@'],
    ['all four', 'abCD12!@abCD12'],
    ['letters beyond ASCII, a space and digits', 'éèà ÉÈÀ 1234 ']
  ])('accepts a password of %s', (_label, password) => {
    expect(checkPassword(password, email)).toBeNull()
  })

  it('refuses a password that contains the name part of the email, whatever its case', () => {
    expect(checkPassword('xxOWNERxx-Pass1', email)).toBe('The password must not contain the name part of your email address.')
    expect(checkPassword('xxownerxx-Pass1', email)).toBe('The password must not contain the name part of your email address.')
  })

  it('ignores a name part shorter than four characters', () => {
    expect(checkPassword('xxabcxx-Pass1234', 'abc@example.com')).toBeNull()
    expect(checkPassword('xxabcdxx-Pass1234', 'abcd@example.com')).toBe(
      'The password must not contain the name part of your email address.'
    )
  })

  it('does not look at the domain, and reports the length before the other rules', () => {
    expect(checkPassword('Example.com-Pass1', email)).toBeNull()
    expect(checkPassword('owner', email)).toBe('The password must be at least 12 characters long.')
  })
})
