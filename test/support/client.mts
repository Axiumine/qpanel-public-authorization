import { randomInt } from 'node:crypto'

import { uniqueUserAgent } from './audit.mts'

export interface TestClient {
  readonly ip: string
  readonly userAgent: string
  /** The request headers that make the server see this client, on a server built with `trustProxy: true`. */
  readonly headers: Record<string, string>
}

/**
 * A caller of its own: an address from 10.0.0.0/8 (what nginx would append to `X-Forwarded-For`) and a unique `User-Agent`.
 * Rate limits count by address and the audit trail is found by user agent, so two tests that use two clients never share a counter
 * or a row. The server under test must have `trustProxy: true`. `address` is for a test about the address itself (an IPv6 network):
 * it must be one no other test uses, since the limits count by it.
 */
export function newTestClient(label: string, address?: string): TestClient {
  const ip = address ?? `10.${String(randomInt(256))}.${String(randomInt(256))}.${String(1 + randomInt(254))}`
  const userAgent = uniqueUserAgent(label)

  return { ip, userAgent, headers: { 'user-agent': userAgent, 'x-forwarded-for': ip } }
}
