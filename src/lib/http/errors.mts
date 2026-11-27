import { STATUS_CODES } from 'node:http'

/**
 * The HTTP status of an error that reached the Koa error handler: the `status` of a body-parser or Koa error when it is a
 * client or server error, and 500 for anything else. (A GraphQL error never gets here: Apollo answers it itself.)
 */
export function errorStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status

  return typeof status === 'number' && status >= 400 && status <= 599 ? status : 500
}

/**
 * The body of that answer: the standard name of the status and nothing else. A body-parser error quotes the text that did not
 * parse and a driver error names hosts and constraints, and neither belongs in a response.
 */
export function errorBody(error: unknown): { message: string } {
  return { message: STATUS_CODES[errorStatus(error)] ?? 'Internal Server Error' }
}
