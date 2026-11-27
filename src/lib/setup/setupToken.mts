import {
  deleteSetupToken,
  issueSetupToken,
  SETUP_TOKEN_TTL_SECONDS
} from '@thedoctorweb_agency/qpanel-common/session/oneShotTokens'

import type { AppDeps } from '../../deps.mts'
import type { Output } from '../../output.mts'
import { adminExists } from '../admin/adminExists.mts'

const DAY_SECONDS = 24 * 60 * 60
const SETUP_TOKEN_DAYS = SETUP_TOKEN_TTL_SECONDS / DAY_SECONDS
const RULE = '='.repeat(72)

/**
 * The banner the setup token is printed in. ⚠️ This is the one place a secret is ever written out in the clear, and it goes to
 * `Output.print` (the service's stdout) once per boot, never to a logger: ADR-008 makes access to that log the proof that
 * whoever sets the instance up controls the server.
 */
export function formatSetupBanner(token: string): string {
  return [
    '',
    RULE,
    `qPanel has no admin account yet. Setup token (valid for ${String(SETUP_TOKEN_DAYS)} days, replaced by a new one on every restart):`,
    '',
    `    ${token}`,
    '',
    'Enter it in the setup form with the email and password of the admin. It is printed here once and nowhere else.',
    RULE,
    ''
  ].join('\n')
}

/**
 * At boot: while the `admin` table is empty, mints the setup token, stores its SHA-256 in Redis for `SETUP_TOKEN_TTL_SECONDS`
 * (a restart overwrites it: only the last token printed works) and prints it. Once the admin exists it deletes whatever token
 * is left, so a token from before the setup cannot linger. Answers whether a token was issued.
 */
export async function announceSetupToken(deps: Pick<AppDeps, 'db' | 'redis' | 'keys'>, output: Output): Promise<boolean> {
  if (await adminExists(deps.db)) {
    await deleteSetupToken(deps.redis, deps.keys)
    return false
  }

  output.print(formatSetupBanner(await issueSetupToken(deps.redis, deps.keys)))
  return true
}
