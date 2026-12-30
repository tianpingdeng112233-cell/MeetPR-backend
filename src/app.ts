import type { SendSmsAlert } from './services/mail';
import { isStudentPhoneRequest } from './routes/auth/student-phone';
import { sitePath } from './routes/events/site';
import type { sendOtp } from './services/sms';
import type { Pool } from 'pg';
import { createSuspensionCheck, type SuspensionCheck } from './services/account-suspension';
import path from 'node:path';

import compression from 'compression';
import cors from 'cors';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import type { Kysely } from 'kysely';
import pinoHttp from 'pino-http';

import type { Config } from './config';
import type { Database } from './db/types';
import type { Logger } from './logger';
import { createRequireAuth } from './middleware/auth';
import { createErrorHandler } from './middleware/errorHandler';
import { notFound } from './middleware/notFound';
import { createGlobalRateLimit } from './middleware/rateLimit';
import { operationLog } from './middleware/operation-log';
import { requestId } from './middleware/requestId';
import type { RealtimeHub } from './realtime/hub';
import { coachSignupErrorHandler, isCoachSignupRequest } from './routes/auth/coach-signup';
import { mountRoutes } from './routes';
import { redirectToCoach } from './routes/coach-onboarding-pages';
import { contactRequestsCors, contactRequestsPath } from './routes/contact-requests';
import { inviteLandingPagesRouter } from './routes/invite-landing-pages';
import { referralPagesRouter } from './routes/referral-pages';
import type { OssService } from './services/oss';
import type { PlanImportModel } from './services/plan-import/model';
import { planImportJson } from './services/plan-import/json';

export interface AppDeps {
  sendSmsAlert?: SendSmsAlert | undefined;
  sendOtp?: typeof sendOtp | undefined;
  isSuspended?: SuspensionCheck;
  planImportModel?: PlanImportModel | undefined;
  config: Config;
  logger: Logger;
  db: Kysely<Database>;
  auditDb?: Kysely<Database> | undefined;
  snapshotPool?: Pool | undefined;
  /** Absent when OSS env vars are not configured — /uploads/* answers 503. */
  oss?: OssService | undefined;
  /** Optional so HTTP-only tests and embeddings keep realtime publishing disabled. */
  hub?: RealtimeHub | undefined;
}

const pendingRevisionJsonError: ErrorRequestHandler = (err, _req, res, next) => {
  const bodyParserError = err as { type?: unknown };
  if (bodyParserError.type === 'entity.too.large') {
    res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
    return;
  }
  next(err);
};

export function createApp(deps: AppDeps): Express {
  const { config, logger } = deps;
  const app = express();

  app.set('trust proxy', config.TRUST_PROXY);
  app.use(requestId);
  app.use(operationLog({ config, logger, db: deps.auditDb ?? deps.db }));

  app.use(
    helmet({
      contentSecurityPolicy: false,
      // HSTS is only emitted once FORCE_HTTPS is on (the HTTPS go-live switch),
      // so localhost and HTTP test clients — and a pre-TLS production build —
      // remain usable.
      ...(config.FORCE_HTTPS ? {} : { strictTransportSecurity: false }),
    }),
  );
  // Contact POSTs use their own body parser after HTTPS enforcement and limiting.
  // Handle their preflight here, before the default CORS policy answers OPTIONS.
  const requestMiddleware = express.Router();
  const skipDefaults: RequestHandler = (_req, res, next) => {
    res.vary('Origin');
    next('router');
  };
  requestMiddleware
    .route([contactRequestsPath, sitePath])
    .post(contactRequestsCors, skipDefaults)
    .options(contactRequestsCors, skipDefaults);
  requestMiddleware.use(
    cors({
      origin:
        config.CORS_ORIGIN === '*' ? true : config.CORS_ORIGIN.split(',').map((s) => s.trim()),
    }),
  );
  // Compress every sizeable response, negotiating br or gzip per the client's
  // Accept-Encoding. The student app's cold start pulls the whole exercise
  // catalogue (~1200 rows) on the critical path of its first paint, and that
  // JSON gzips ~17:1 — the cheapest win available on a link whose round trips
  // were measured between 0.4s and 2.9s. Transparent to live clients: the
  // entity body is unchanged, and a client that only accepts identity still
  // gets an uncompressed response. ETags stay stable because Express derives
  // them from the pre-compression body, which is what lets the iOS catalogue
  // cache revalidate with If-None-Match.
  requestMiddleware.use(compression());
  // A template (capped at 1 MiB) expands about 2x as training days and 6x as an
  // editor snapshot. Both writes must fit in one request to stay atomic.
  requestMiddleware.post('/plans/:id/days/batch', express.json({ limit: '5mb' }));
  // PUT caps serialized `content` at 8 MiB. Allow 10 MiB for the full JSON envelope.
  const revisionPath = '/plans/:id/pending-revision';
  requestMiddleware.put(revisionPath, express.json({ limit: '10mb' }), pendingRevisionJsonError);
  // Keep the original limit for other methods. Express skips already parsed bodies.
  requestMiddleware.use(revisionPath, express.json({ limit: '2mb' }), pendingRevisionJsonError);
  requestMiddleware.use('/coach/plan-imports', ...planImportJson());
  // Payment notifications need the exact signed body. VIP form parse errors
  // must be handled locally so the shared logger never receives a raw body.
  requestMiddleware.use(['/payments', '/coach/vip', '/admin/vip'], skipDefaults);
  if (!config.STUDENT_PHONE_AUTH_ENABLED) {
    requestMiddleware.use((req, res, next) => {
      if (isStudentPhoneRequest(req)) res.status(404).json({ error: 'not_found' });
      else next();
    });
  }
  if (!config.COACH_SELF_SIGNUP_ENABLED) {
    // Hide credential POSTs before parsing or logging their untrusted bodies.
    requestMiddleware.use((req, res, next) => {
      if (isCoachSignupRequest(req)) notFound(req, res, next);
      else next();
    });
  }
  // Feedback authenticates before decoding its multipart body.
  requestMiddleware.post('/student/feedback', skipDefaults);
  requestMiddleware.use(express.json({ limit: '1mb' }));
  app.use(requestMiddleware);
  if (config.FORCE_HTTPS) {
    app.use((req, res, next) => {
      // TLS terminates at the trusted reverse proxy. /health is kept available
      // for the load balancer's internal HTTP health check; it exposes no user
      // data or credentials. Every public API route fails closed otherwise.
      // Gated on FORCE_HTTPS so this only activates at HTTPS go-live.
      if (req.path === '/health' || req.secure) {
        next();
        return;
      }
      res.status(426).json({ error: 'HTTPS_REQUIRED' });
    });
  }
  app.use(
    pinoHttp({
      logger,
      wrapSerializers: false,
      serializers: {
        req: (req: express.Request) => ({
          id: req.id,
          method: req.method,
          url: req.path,
          remoteAddress: req.ip,
          remotePort: req.socket.remotePort,
        }),
        res: (res: express.Response) => ({ statusCode: res.statusCode }),
      },
      customProps: (request) => {
        const req = request as express.Request;
        // pino-http resolves customProps at start and again at completion.
        const actor = req.user ?? req.auditActor;
        return actor ? { userId: actor.id } : { reqId: req.id };
      },
    }),
  );
  app.use(createGlobalRateLimit(config));

  const isSuspended = deps.isSuspended ?? createSuspensionCheck(deps.db, deps.snapshotPool);
  mountRoutes(app, {
    isSuspended,
    config,
    db: deps.db,
    auditDb: deps.auditDb,
    snapshotPool: deps.snapshotPool,
    logger,
    hub: deps.hub,
    oss: deps.oss,
    requireAuth: createRequireAuth(config, isSuspended),
    planImportModel: deps.planImportModel,
    sendSmsAlert: deps.sendSmsAlert,
    sendOtp: deps.sendOtp,
  });

  // Serve the bundled plan-web frontend (self-hosted, same-origin) when present.
  // API routes above win; static assets next; a browser navigation to a client-side
  // route falls back to the SPA. Content-negotiated so this shared API+SPA origin does
  // not turn unmatched API GETs into HTML: only requests that explicitly prefer HTML
  // (real browser navigations) get the SPA; API clients (Accept: application/json, or
  // */* which resolves to the first listed type) fall through to notFound's JSON 404 —
  // this backend also serves the iOS app, whose error handling expects JSON.
  // web/ is absent in dev (no build) — sendFile errors then fall through to notFound.
  const webDir = path.resolve(process.cwd(), 'web');
  app.get(/^\/$/, redirectToCoach);
  app.use(express.static(webDir));
  app.use(inviteLandingPagesRouter(webDir, deps.db));
  app.use(referralPagesRouter(webDir, deps.db, config));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.accepts(['json', 'html']) !== 'html') {
      next();
      return;
    }
    // err is Error | undefined at runtime (undefined on success) despite express's
    // non-optional Errback type; annotate so the truthiness check is honest.
    res.sendFile(path.join(webDir, 'index.html'), (err: Error | undefined) => {
      if (err) next();
    });
  });

  app.use(notFound);
  if (config.COACH_SELF_SIGNUP_ENABLED) app.use(coachSignupErrorHandler(logger));
  if (config.STUDENT_PHONE_AUTH_ENABLED)
    app.use(coachSignupErrorHandler(logger, isStudentPhoneRequest, 'student_phone_request_failed'));
  app.use(createErrorHandler(logger));

  return app;
}
