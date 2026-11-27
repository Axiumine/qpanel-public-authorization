import { describe, expect, it } from 'vitest'

import { formatSetupBanner } from '../../src/lib/setup/setupToken.mts'

describe('formatSetupBanner', () => {
  const banner = formatSetupBanner('the-token-value')

  it('shows the token once, on a line of its own', () => {
    expect(banner.split('the-token-value')).toHaveLength(2)
    expect(banner.split('\n')).toContain('    the-token-value')
  })

  it('says why, how long the token lives and that it is printed nowhere else', () => {
    expect(banner).toContain('qPanel has no admin account yet.')
    expect(banner).toContain('valid for 7 days')
    expect(banner).toContain('replaced by a new one on every restart')
    expect(banner).toContain('printed here once and nowhere else')
  })

  it('stands out: a rule above and below, and it ends with a newline', () => {
    const lines = banner.split('\n')

    expect(lines[0]).toBe('')
    expect(lines[1]).toBe('='.repeat(72))
    expect(lines.at(-2)).toBe('='.repeat(72))
    expect(banner.endsWith('\n')).toBe(true)
  })
})
