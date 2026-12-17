import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';

const HEADER = 'x-request-id';

export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.headers[HEADER];
  // Keep the correlation key bounded for database indexes and access logs.
  const id =
    typeof incoming === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
      ? incoming
      : randomUUID();
  req.id = id;
  res.setHeader('X-Request-Id', id);
  next();
};

// pino-http also declares req.id as a broader type. The app always installs
// requestId first, while separately mounted routers may not have an ID.
export function requestIdOf(req: Request): string {
  return typeof req.id === 'string' ? req.id : randomUUID();
}
