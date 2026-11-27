import { describe, expect, it } from 'vitest'

import { BCRYPT_ROUNDS, createPasswordHasher } from '../../src/lib/auth/password.mts'

describe('the password hasher', () => {
  it('hashes with bcrypt at 14 rounds by default, the cost the policy sets', async () => {
    const hasher = createPasswordHasher()
    const passwordHash = await hasher.hash('a password')

    expect(BCRYPT_ROUNDS).toBe(14)
    expect(passwordHash).toMatch(/^\$2[aby]\$14\$[./A-Za-z0-9]{53}$/)
  })

  it('hashes with the cost it is given', async () => {
    expect(await createPasswordHasher(4).hash('a password')).toMatch(/^\$2[aby]\$04\$/)
  })

  it('salts every hash, and verifies the password it hashed and no other', async () => {
    const hasher = createPasswordHasher(4)
    const first = await hasher.hash('a password')
    const second = await hasher.hash('a password')

    expect(first).not.toBe(second)
    expect(await hasher.verify('a password', first)).toBe(true)
    expect(await hasher.verify('a password', second)).toBe(true)
    expect(await hasher.verify('another password', first)).toBe(false)
    expect(await hasher.verify('', first)).toBe(false)
  })

  it('verifies against a hash made at another cost: the cost is in the hash', async () => {
    const stored = await createPasswordHasher(4).hash('a password')

    expect(await createPasswordHasher(6).verify('a password', stored)).toBe(true)
  })
})

describe('the dummy hash', () => {
  it('is a real hash of the cost of every other one: 14 rounds by default, so an unknown email takes as long as a wrong password', async () => {
    expect(await createPasswordHasher().dummyHash).toMatch(/^\$2[aby]\$14\$[./A-Za-z0-9]{53}$/)
  })

  it('has the cost it was made with', async () => {
    expect(await createPasswordHasher(4).dummyHash).toMatch(/^\$2[aby]\$04\$/)
  })

  it('is made once per hasher and differs between hashers, and nothing verifies against it', async () => {
    const hasher = createPasswordHasher(4)
    const other = createPasswordHasher(4)

    expect(await hasher.dummyHash).toBe(await hasher.dummyHash)
    expect(await hasher.dummyHash).not.toBe(await other.dummyHash)
    expect(await hasher.verify('', await hasher.dummyHash)).toBe(false)
    expect(await hasher.verify('password', await hasher.dummyHash)).toBe(false)
  })
})
