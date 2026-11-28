import { describe, expect, it } from 'vitest'

import { formatSetupBanner } from '../../src/lib/setup/setupToken.mts'

describe('formatSetupBanner', () => {
  // Made inside each test, never while the file is collected: Stryker runs a mutant of code that executes at collection as a
  // "static" one, and a mutant like that has no test it is attributed to.
  const makeBanner = (): string => formatSetupBanner('the-token-value')

  it('shows the token once, on a line of its own', () => {
    const banner = makeBanner()

    expect(banner.split('the-token-value')).toHaveLength(2)
    expect(banner.split('\n')).toContain('    the-token-value')
  })

  it('says why, how long the token lives and that it is printed nowhere else', () => {
    const banner = makeBanner()

    expect(banner).toContain('qPanel has no admin account yet.')
    expect(banner).toContain('valid for 7 days')
    expect(banner).toContain('replaced by a new one on every restart')
    expect(banner).toContain('printed here once and nowhere else')
  })

  it('is exactly this text, blank lines and all', () => {
    expect(makeBanner().split('\n')).toEqual([
      '',
      '='.repeat(72),
      'qPanel has no admin account yet. Setup token (valid for 7 days, replaced by a new one on every restart):',
      '',
      '    the-token-value',
      '',
      'Enter it in the setup form with the email and password of the admin. It is printed here once and nowhere else.',
      '='.repeat(72),
      ''
    ])
  })

  it('stands out: a rule above and below, and it ends with a newline', () => {
    const banner = makeBanner()
    const lines = banner.split('\n')

    expect(lines[0]).toBe('')
    expect(lines[1]).toBe('='.repeat(72))
    expect(lines.at(-2)).toBe('='.repeat(72))
    expect(banner.endsWith('\n')).toBe(true)
  })
})
