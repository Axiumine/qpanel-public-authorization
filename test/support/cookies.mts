import Keygrip from 'keygrip'

/**
 * The algorithm koa-utils' `verifySignedRefreshToken` and the other services sign and verify with. The literal on purpose, not
 * `KEYGRIP_ALGORITHM` of qpanel-common: a test that read that constant would agree with any value of it (Keygrip turns an empty
 * algorithm into sha1), and a service that signed with another algorithm than its siblings would log nobody in.
 */
const SIBLING_KEYGRIP_ALGORITHM = 'sha512'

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

/** How many seconds from now the browser would keep the cookie, from its `expires` attribute. */
export function lifetimeSeconds(cookie: SetCookie): number {
  const expires = cookie.attributes.find((attribute) => attribute.startsWith('expires='))

  return (Date.parse(expires?.slice('expires='.length) ?? '') - Date.now()) / 1000
}

/**
 * What `verifySignedRefreshToken` of koa-utils does in the services that read the cookie: the signature must verify, over
 * `refresh_token=<value>`, with a Keygrip built the same way. Answers the token it vouches for, or `undefined`.
 */
export function verifiedRefreshToken(cookies: readonly SetCookie[], keygripKeys: readonly string[]): string | undefined {
  const token = cookies.find((cookie) => cookie.name === 'refresh_token')
  const signature = cookies.find((cookie) => cookie.name === 'refresh_token.sig')
  if (token === undefined || signature === undefined) return undefined

  return new Keygrip([...keygripKeys], SIBLING_KEYGRIP_ALGORITHM).index(`refresh_token=${token.value}`, signature.value) === -1
    ? undefined
    : token.value
}
