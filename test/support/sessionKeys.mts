import {
  createSessionSigner,
  createSessionVerifier,
  type SessionVerifier,
  sessionVerifyKeyOf
} from '@axiumine/qpanel-common/session/sessionSignature'

// A local copy of qpanel-common's test helper (test/support/sessionKeys.mts there), adapted to the stores this suite has: a Redis
// cluster client and the small stubs of the unit tests, whose `hSet` and `hGetAll` answer a promise.

/** What a service that creates or rotates a session is given as `SESSION_SIGNING_KEY`: base64 of 32 bytes. Made up, never a real key. */
export const TEST_SIGNING_KEY = Buffer.alloc(32, 7).toString('base64')

/** What it holds: it signs, and opens what it signed. */
export const TEST_SIGNER = createSessionSigner(TEST_SIGNING_KEY)

/** What a service that only reads a session is given as `SESSION_VERIFY_KEY`: the public key, plain text. */
export const TEST_VERIFY_KEY = sessionVerifyKeyOf(TEST_SIGNING_KEY)
export const TEST_VERIFIER: SessionVerifier = createSessionVerifier(TEST_VERIFY_KEY)

/** A second key and its signer, for the tests that prove a hash signed with another key is refused. */
export const OTHER_SIGNING_KEY = Buffer.alloc(32, 9).toString('base64')
export const OTHER_SIGNER = createSessionSigner(OTHER_SIGNING_KEY)

/** Seeds a session hash as a service wrote it: with its signature. A hash written with a bare `hSet` has none, which is what a forgery looks like. */
export async function seedSealed(
  store: { hSet(key: string, value: Record<string, string>): Promise<unknown> },
  key: string,
  fields: Record<string, string>
): Promise<void> {
  await store.hSet(key, TEST_SIGNER.seal(key, fields))
}

/** A stored session hash as it is, signature included: what a Redis reader without the key sees. `{}` when there is none. */
export async function rawHash(store: { hGetAll(key: string): Promise<Record<string, string>> }, key: string) {
  return { ...(await store.hGetAll(key)) }
}

/** A stored session hash as a service reads it: opened with the tests' key, and `{}` when it is not signed for this key and these fields. */
export async function unsealed(
  store: { hGetAll(key: string): Promise<Record<string, string>> },
  key: string
): Promise<Record<string, string>> {
  return TEST_SIGNER.open(key, await rawHash(store, key))
}
