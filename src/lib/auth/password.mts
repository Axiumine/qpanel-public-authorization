import { randomBytes } from 'node:crypto'

import { compare, hash } from '@node-rs/bcrypt'

/** The bcrypt cost of every password hash qPanel writes (docs/security.md). One constant, so the policy cannot drift. */
export const BCRYPT_ROUNDS = 14

/** Hashes and checks the admin's password. A seam, so a test builds the server with a cheap cost and production gets 14 rounds. */
export interface PasswordHasher {
  hash(password: string): Promise<string>
  /** `true` when `password` is the one `passwordHash` was made from. The cost is read from the hash itself. */
  verify(password: string, passwordHash: string): Promise<boolean>
  /**
   * A real hash, made here with the cost of `hash`, of 32 random bytes that are never kept: no password verifies against it.
   * `authenticate` compares against it when the email is not the admin's, so an unknown email takes as long as a wrong
   * password. Made per process rather than written in the source: it is the same cost as every hash this hasher writes by
   * construction, and there is no hash in the repository.
   */
  readonly dummyHash: Promise<string>
}

/** `rounds` is 14 everywhere but in the tests: bcrypt at 14 rounds takes a quarter of a second, by design. */
export function createPasswordHasher(rounds: number = BCRYPT_ROUNDS): PasswordHasher {
  return {
    hash: (password) => hash(password, { cost: rounds }),
    verify: (password, passwordHash) => compare(password, passwordHash),
    dummyHash: hash(randomBytes(32).toString('hex'), { cost: rounds })
  }
}
