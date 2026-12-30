import type { SuspensionCheck } from '../services/account-suspension';
import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';

import { allowLegacyTokens, jwtAudience, jwtIssuer, type Config } from '../config';
import { USER_ROLES, type UserRole } from '../db/types';

const AccessTokenPayloadSchema = z
  .object({
    sub: z.string().min(1),
    role: z.enum(USER_ROLES),
    typ: z.literal('access'),
    aud: z.string().min(1),
    iss: z.string().min(1),
    iat: z.number().int(),
    exp: z.number().int(),
  })
  .strict();

// Tokens issued before the typ/aud/iss claims existed only carry sub/role.
// A wrong typ is still rejected, so a refresh token can never satisfy this path.
const LegacyAccessTokenPayloadSchema = z
  .object({
    sub: z.string().min(1),
    role: z.enum(USER_ROLES),
    typ: z.literal('access').optional(),
  })
  .passthrough();

export type AccessTokenPayload = z.infer<typeof AccessTokenPayloadSchema>;

type AuthConfig = Pick<
  Config,
  'JWT_ACCESS_SECRET' | 'JWT_AUDIENCE' | 'JWT_ISSUER' | 'AUTH_ALLOW_LEGACY_TOKENS'
>;

interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

/**
 * The single source of truth for access-token validation, shared by the strict
 * (createRequireAuth) and optional (createOptionalAuth) guards. Returns the
 * authenticated principal, or null for any failure — missing/blank header,
 * bad signature, wrong algorithm/aud/iss, expiry, or a payload that fails the
 * schema. Never throws and never mutates the request.
 *
 * Security posture: HS256 only, aud/iss enforced. When legacy grace is on, a
 * token that fails the strict verify is retried WITHOUT the aud/iss requirement
 * so sessions minted before those claims existed keep working; signature and
 * expiry are still enforced, so a tampered or expired (TokenExpiredError) token
 * is rejected on both paths. A wrong `typ` never satisfies either schema, so a
 * refresh token can't cross into an access-protected surface.
 */
function verifiedAccess(header: string | undefined, config: AuthConfig) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return null;
  }

  const token = header.slice('Bearer '.length).trim();
  if (token.length === 0) {
    return null;
  }

  let payload: unknown;
  let legacy = false;
  try {
    payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      audience: jwtAudience(config),
      issuer: jwtIssuer(config),
    });
  } catch (error: unknown) {
    if (!allowLegacyTokens(config) || error instanceof jwt.TokenExpiredError) {
      return null;
    }
    try {
      payload = jwt.verify(token, config.JWT_ACCESS_SECRET, { algorithms: ['HS256'] });
      legacy = true;
    } catch {
      return null;
    }
  }

  const parsed = (legacy ? LegacyAccessTokenPayloadSchema : AccessTokenPayloadSchema).safeParse(
    payload,
  );
  if (!parsed.success) {
    return null;
  }

  return {
    user: { id: parsed.data.sub, role: parsed.data.role },
    iat: parsed.data.iat,
  };
}

export function verifyBearerToken(
  header: string | undefined,
  config: AuthConfig,
): AuthenticatedUser | null {
  return verifiedAccess(header, config)?.user ?? null;
}

function bearerAuth(
  config: AuthConfig,
  isSuspended: SuspensionCheck,
  required: boolean,
): RequestHandler {
  return (req, res, next) => {
    delete req.user;
    delete req.accessTokenIat;
    const access = verifiedAccess(req.headers.authorization, config);
    if (!access) {
      if (required) res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
      else next();
      return;
    }
    void isSuspended(access.user.id)
      .then((blocked) => {
        // A disconnect while awaiting auth has already ended request auditing.
        if (res.destroyed) return;
        if (blocked) {
          res.status(401).json({ error: 'ACCOUNT_SUSPENDED' });
          return;
        }
        req.user = access.user;
        if (typeof access.iat === 'number' && Number.isSafeInteger(access.iat))
          req.accessTokenIat = access.iat;
        next();
      })
      .catch(next);
  };
}

export function createRequireAuth(
  config: AuthConfig,
  isSuspended: SuspensionCheck,
): RequestHandler {
  return bearerAuth(config, isSuspended, true);
}

/** Anonymous/invalid tokens still reach the pre-login funnel. A suspended principal gets 401. */
export function createOptionalAuth(
  config: AuthConfig,
  isSuspended: SuspensionCheck,
): RequestHandler {
  return bearerAuth(config, isSuspended, false);
}

export function requireRole(...allowed: AccessTokenPayload['role'][]): RequestHandler {
  return (req, res, next) => {
    if (!req.user) {
      res.status(401).json({ error: 'AUTH_INVALID_TOKEN' });
      return;
    }

    if (!allowed.includes(req.user.role)) {
      res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
      return;
    }

    next();
  };
}
