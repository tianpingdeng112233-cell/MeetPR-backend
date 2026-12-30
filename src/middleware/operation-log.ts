import { requestIdOf } from './requestId';
import type { Request, RequestHandler } from 'express';
import type { Kysely } from 'kysely';
import type { Config } from '../config';
import type { Database } from '../db/types';
import type { Logger } from '../logger';

const authPaths = new Set([
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/apple',
  '/auth/google',
  '/auth/email/login',
  '/auth/email/register',
  '/auth/email/reset',
  '/auth/student/register',
  '/auth/student/sms-login',
  '/auth/student/reset-password',
  '/auth/coach/register',
  '/auth/coach/sms-login',
  '/auth/coach/reset-password',
  '/public/coach-reviews/auth/login',
]);

const defaultPortHeaders = ['X-Forwarded-Client-Port', 'X-Client-Port', 'RemoteIp-Port'];

function sourcePort(req: Request, headers: string[]) {
  for (const header of headers) {
    const value = req.get(header)?.trim();
    if (value && /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535)
      return { src_port: Number(value), src_port_source: 'header' as const };
  }
  return { src_port: req.socket.remotePort ?? null, src_port_source: 'proxy' as const };
}

function routeTemplate(req: Request) {
  const route = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof route !== 'string') return 'unmatched';
  // Express expands params in the mount path, even for a templated child route.
  const base = req.baseUrl
    .toLowerCase()
    .replace(/^\/coach\/students\/[^/]+\/meet-results$/, '/coach/students/:id/meet-results');
  return base + (route === '/' && base ? '' : route);
}

export function operationLog({
  config,
  db,
  logger,
}: {
  config: Config;
  db: Kysely<Database>;
  logger: Logger;
}): RequestHandler {
  const headers =
    config.TRUST_PROXY > 0
      ? (config.CLIENT_PORT_HEADERS?.split(/\s*,\s*/) ?? defaultPortHeaders)
      : [];
  return (req, res, next) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      next();
      return;
    }
    // The socket may already be gone on an early close.
    const source = { src_ip: req.ip ?? null, ...sourcePort(req, headers) };
    const path = req.path;
    const normalized = path.toLowerCase().replace(/\/$/, '');
    const authPath = req.method === 'POST' && authPaths.has(normalized);
    const record = async (status: number) => {
      const actor = req.user ?? req.auditActor;
      if (!actor && !authPath) return;
      const template = authPath ? normalized : routeTemplate(req);
      await db
        .insertInto('user_operation_logs')
        .values({
          user_id: actor?.id ?? null,
          role: actor?.role ?? null,
          op_type: req.method + ' ' + template,
          ...source,
          dest_host: req.get('host') ?? null,
          dest_path: path,
          http_method: req.method,
          status_code: status,
          user_agent: req.get('user-agent') ?? null,
          app_platform: req.get('x-app-platform') ?? req.get('x-meetpr-platform') ?? null,
          app_version: req.get('x-app-version') ?? req.get('x-meetpr-version') ?? null,
          request_id: requestIdOf(req),
        })
        .execute();
    };
    const complete = () => {
      res.off('finish', complete);
      res.off('close', complete);
      // 499 denotes a client disconnect, not the outcome of the transaction.
      void record(res.writableFinished ? res.statusCode : 499).catch(() => {
        logger.error({ reqId: req.id }, 'user_operation_log_failed');
      });
    };
    res.once('finish', complete);
    res.once('close', complete);
    next();
  };
}
