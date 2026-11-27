import Keygrip from 'keygrip'

import { KEYGRIP_ALGORITHM } from '../../src/app.mts'

export interface SetCookie {
  readonly name: string
  readonly value: string
  /** The attributes after the first pair, lower-cased: `httponly`, `samesite=strict`, `max-age=...`. */
  readonly attributes: readonly string[]
}

/** Parses every `Set-Cookie` header of a response. */
export function parseSetCookies(headers: Headers): SetCookie[] {
  return headers.getSetCookie().map((line) => {
    const [pair = '', ...attributes] = line.split(';').map((part) => part.trim())
    const separator = pair.indexOf('=')

    return {
      name: pair.slice(0, separator),
      value: pair.slice(separator + 1),
      attributes: attributes.map((a) => a.toLowerCase())
    }
  })
}

/**
 * What `verifySignedRefreshToken` of koa-utils does in the services that read the cookie: the signature must verify, over
 * `refresh_token=<value>`, with a Keygrip built the same way. Answers the token it vouches for, or `undefined`.
 */
export function verifiedRefreshToken(cookies: readonly SetCookie[], keygripKeys: readonly string[]): string | undefined {
  const token = cookies.find((cookie) => cookie.name === 'refresh_token')
  const signature = cookies.find((cookie) => cookie.name === 'refresh_token.sig')
  if (token === undefined || signature === undefined) return undefined

  return new Keygrip([...keygripKeys], KEYGRIP_ALGORITHM).index(`refresh_token=${token.value}`, signature.value) === -1
    ? undefined
    : token.value
}
