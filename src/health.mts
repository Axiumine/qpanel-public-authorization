/** The body of `GET /health`: the process is up and serving. It checks no datastore, so a probe never loads one. */
export function healthResponse(now: Date = new Date()): { status: 'OK'; timestamp: string } {
  return { status: 'OK', timestamp: now.toISOString() }
}
