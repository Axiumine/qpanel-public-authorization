import { compare, hash } from '@node-rs/bcrypt'

/** The bcrypt cost of every password hash qPanel writes (docs/security.md). One constant, so the policy cannot drift. */
export const BCRYPT_ROUNDS = 14

/** Hashes and checks the admin's password. A seam, so a test builds the server with a cheap cost and production gets 14 rounds. */
export interface PasswordHasher {
  hash(password: string): Promise<string>
  /** `true` when `password` is the one `passwordHash` was made from. The cost is read from the hash itself. */
  verify(password: string, passwordHash: string): Promise<boolean>
}

/** `rounds` is 14 everywhere but in the tests: bcrypt at 14 rounds takes a quarter of a second, by design. */
export function createPasswordHasher(rounds: number = BCRYPT_ROUNDS): PasswordHasher {
  return {
    hash: (password) => hash(password, rounds),
    verify: (password, passwordHash) => compare(password, passwordHash)
  }
}
