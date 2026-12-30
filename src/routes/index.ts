import type { SendSmsAlert } from '../services/mail';
import { studentPhoneRouter } from './auth/student-phone';
import { siteCounts, sitePath } from './events/site';
import { referralRouter } from './referral';
import { publicReferralRouter } from './public-referral';
import { vipRouters, vipErrors } from './vip-payments';
import type { sendOtp } from '../services/sms';
import { coachSignupRouter } from './auth/coach-signup';
import { coachEntitlementRouter } from './coach-entitlements';
import { contactRequestsRouter } from './contact-requests';
import type { Pool } from 'pg';
import type { SuspensionCheck } from '../services/account-suspension';
import { createContentFilter } from '../services/content-filter';
import { contentReportsRouter } from './content-reports';
import { coachReviewsRouter } from './coach-reviews';
import { createPreferredLocale } from '../middleware/preferred-locale';
import type { Express, RequestHandler } from 'express';
import type { Kysely } from 'kysely';

import type { Config } from '../config';
import type { Database } from '../db/types';
import type { Logger } from '../logger';
import { createOptionalAuth } from '../middleware/auth';
import type { RealtimeHub } from '../realtime/hub';
import { adminRouter } from './admin';
import { appMinVersionRouter } from './app-min-version';
import { coachOnboardingPagesRouter } from './coach-onboarding-pages';
import { publicInvitesRouter } from './public-invites';
import { coachApplicationsRouter } from './coach-applications';
import { authRouter } from './auth';
import { coachBindRequestsRouter, studentBindRequestsRouter } from './bind-requests';
import { coachRouter } from './coach';
import { coachOverviewAlertsRouter } from './coach-overview-alerts';
import { conversationsRouter } from './conversations';
import { devicesRouter } from './devices';
import { eventsRouter } from './events';
import { coachEvaluationsRouter, studentEvaluationsRouter } from './evaluations';
import { exercisesRouter } from './exercises';
import { coachExerciseStatsRouter } from './exercise-stats';
import { coachFeedbackRouter, feedbackRouter, studentFeedbackRouter } from './feedback';
import { coachInviteCodesRouter } from './invite-codes';
import { meRouter } from './me';
import { coachMeetResultsRouter, meetErrors, studentMeetResultsRouter } from './meet-results';
import { bodyWeightsRouter } from './body-weights';
import { coachOneRmRouter, studentOnboardingRouter } from './onboarding';
import { studentVideosRouter } from './videos';
import { warmupTemplatesRouter } from './plans/warmup-templates';
import { planTemplatesRouter } from './plans/templates';
import { planGroupsRouter } from './plans/groups';
import { daySkipRouter } from './plans/day-skips';
import { plansRouter, studentPlansRouter } from './plans';
import { planImportsRouter } from './plan-imports';
import type { PlanImportModel } from '../services/plan-import/model';
import { studentReadinessRouter } from './readiness';
import { studentReviewsRouter } from './reviews';
import { setsRouter, studentSetsRouter } from './sets';
import { coachSignalsRouter, studentSignalsRouter } from './signals';
import { selfTrainRouter } from './self-train';
import { appFeedbackRouter } from './app-feedback';
import { studentRouter } from './student';
import { studentTrainingStreakRouter } from './training-streak';
import { uploadsRouter } from './uploads';
import { videoMarkersRouter } from './video-markers';
import type { OssService } from '../services/oss';

interface RouteDeps {
  sendSmsAlert?: SendSmsAlert | undefined;
  sendOtp?: typeof sendOtp | undefined;
  isSuspended: SuspensionCheck;
  planImportModel?: PlanImportModel | undefined;
  config: Config;
  db: Kysely<Database>;
  auditDb?: Kysely<Database> | undefined;
  snapshotPool?: Pool | undefined;
  logger: Logger;
  hub?: RealtimeHub | undefined;
  oss?: OssService | undefined;
  requireAuth: RequestHandler;
}

export function mountRoutes(app: Express, deps: RouteDeps): void {
  const billingEnforced = deps.config.COACH_BILLING_ENFORCED === true;
  const injuryConsentEnforced = deps.config.INJURY_CONSENT_ENFORCED === true;
  const contentBlocked = createContentFilter(deps.db, deps.logger, deps.snapshotPool, deps.auditDb);
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use(createPreferredLocale(deps.config, deps.db, deps.logger));
  app.use(contactRequestsRouter(deps));
  app.use('/referral', referralRouter(deps), vipErrors);
  app.use('/public/referral', publicReferralRouter(deps), vipErrors);
  const vip = vipRouters(deps);
  app.use('/payments', vip.notifications);
  app.use('/coach/vip', deps.requireAuth, vip.coach, vipErrors);
  if (deps.config.NODE_ENV !== 'production' && (deps.config.PAYMENT_PROVIDER ?? 'stub') === 'stub')
    app.use('/dev/vip', deps.requireAuth, vip.dev);
  app.use('/app', appMinVersionRouter(deps.config));

  if (deps.config.STUDENT_PHONE_AUTH_ENABLED) app.use(studentPhoneRouter(deps));
  if (deps.config.COACH_SELF_SIGNUP_ENABLED) {
    app.use(coachSignupRouter({ ...deps, contentBlocked }));
    app.post('/coach-applications', (_req, res) => {
      res.status(410).json({ error: 'APPLICATIONS_CLOSED' });
    });
  }
  app.use(coachOnboardingPagesRouter(deps.config));
  if (deps.config.COACH_ONBOARDING_ENABLED === true) {
    app.use('/coach-applications', coachApplicationsRouter(deps));
    app.use('/public/invites', publicInvitesRouter(deps.db));
  }
  app.use(
    '/auth',
    authRouter({ contentBlocked, config: deps.config, db: deps.db, logger: deps.logger }),
  );
  if (deps.config.COACH_REVIEWS_ENABLED === true) {
    app.use(
      '/public/coach-reviews',
      coachReviewsRouter({ db: deps.db, config: deps.config, contentBlocked }),
    );
    app.use(
      '/admin/coach-reviews',
      createOptionalAuth(deps.config, deps.isSuspended),
      (req, res, next) => {
        if (req.user?.role !== 'admin') {
          res.status(403).json({ error: 'AUTHORIZATION_FORBIDDEN' });
          return;
        }
        next();
      },
    );
  }
  app.use(
    '/admin',
    deps.requireAuth,
    adminRouter({ db: deps.db, oss: deps.oss, onboarding: deps }),
  );
  app.use('/plan-groups', deps.requireAuth, planGroupsRouter(deps.db, billingEnforced));
  app.use(
    '/plans',
    deps.requireAuth,
    daySkipRouter({
      db: deps.db,
      logger: deps.logger,
      contentBlocked,
      hub: deps.hub,
      pushEnabled: deps.config.PUSH_ENABLED,
      enabled: deps.config.STUDENT_DAY_SKIP_ENABLED === true,
    }),
    plansRouter({
      studentDaySkipEnabled: deps.config.STUDENT_DAY_SKIP_ENABLED === true,
      billingEnforced,
      db: deps.db,
      logger: deps.logger,
      pushEnabled: deps.config.PUSH_ENABLED,
      studentWeekDatesEnabled: deps.config.STUDENT_WEEK_DATES_ENABLED === true,
      coachPlanShiftEnabled: deps.config.COACH_PLAN_SHIFT_ENABLED === true,
      restDaysEnabled: deps.config.PLAN_REST_DAYS_ENABLED === true,
    }),
  );
  app.use('/students', deps.requireAuth, studentPlansRouter({ db: deps.db, logger: deps.logger }));
  app.use('/students', deps.requireAuth, studentSetsRouter({ db: deps.db }));
  app.use('/students', deps.requireAuth, studentReadinessRouter({ db: deps.db }));
  app.use('/students', deps.requireAuth, studentReviewsRouter({ db: deps.db }));
  app.use(
    '/students',
    deps.requireAuth,
    studentFeedbackRouter({ billingEnforced, db: deps.db, oss: deps.oss }),
  );
  app.use('/students', deps.requireAuth, studentEvaluationsRouter({ db: deps.db }));
  app.use(
    '/students',
    deps.requireAuth,
    studentOnboardingRouter({ db: deps.db, injuryConsentEnforced }),
  );
  app.use(
    '/coach/students/:id/meet-results',
    deps.requireAuth,
    coachMeetResultsRouter(deps.db),
    meetErrors,
  );
  app.use(
    '/students/me/meet-results',
    deps.requireAuth,
    studentMeetResultsRouter(deps.db),
    meetErrors,
  );
  app.use('/students', deps.requireAuth, bodyWeightsRouter({ db: deps.db }));
  app.use(
    '/students',
    deps.requireAuth,
    studentVideosRouter({ billingEnforced, db: deps.db, oss: deps.oss }),
  );
  app.use('/students', deps.requireAuth, studentSignalsRouter({ db: deps.db }));
  app.use('/students', deps.requireAuth, studentTrainingStreakRouter({ db: deps.db }));
  app.use(
    '/bind-requests',
    deps.requireAuth,
    studentBindRequestsRouter({
      contentBlocked,
      db: deps.db,
      logger: deps.logger,
      pushEnabled: deps.config.PUSH_ENABLED,
    }),
  );
  app.use('/self-train', deps.requireAuth, selfTrainRouter(deps));
  app.use('/exercises', deps.requireAuth, exercisesRouter({ db: deps.db }));
  app.use(
    '/sets',
    deps.requireAuth,
    setsRouter({
      db: deps.db,
      completionEnabled: deps.config.DAY_COMPLETION_V2_ENABLED === true,
      silentCompletionLeavesOpen: deps.config.SILENT_COMPLETION_LEAVES_OPEN === true,
      pushEnabled: deps.config.PUSH_ENABLED,
    }),
  );
  app.use('/feedback', deps.requireAuth, feedbackRouter({ db: deps.db }));
  app.use(
    '/me',
    deps.requireAuth,
    meRouter({ oss: deps.oss, config: deps.config, db: deps.db, logger: deps.logger }),
  );
  app.use('/devices', deps.requireAuth, devicesRouter({ db: deps.db }));
  app.use(
    '/conversations',
    deps.requireAuth,
    contentReportsRouter(deps),
    conversationsRouter({
      billingEnforced,
      contentBlocked,
      db: deps.db,
      logger: deps.logger,
      oss: deps.oss,
      hub: deps.hub,
      pushEnabled: deps.config.PUSH_ENABLED,
    }),
  );
  app.use('/coach/entitlement', deps.requireAuth, coachEntitlementRouter(deps.db, billingEnforced));
  app.use('/warmup-templates', deps.requireAuth, warmupTemplatesRouter(deps.db));
  app.use('/coach/plan-templates', deps.requireAuth, planTemplatesRouter(deps.db));
  app.use('/coach/plan-imports', deps.requireAuth, planImportsRouter(deps));
  app.use(
    '/coach',
    deps.requireAuth,
    coachRouter({ db: deps.db, logger: deps.logger, pushEnabled: deps.config.PUSH_ENABLED }),
  );
  app.use(
    '/coach',
    deps.requireAuth,
    coachOverviewAlertsRouter({
      db: deps.db,
      failedOnly: deps.config.DAY_COMPLETION_V2_ENABLED === true,
    }),
  );
  app.use('/coach', deps.requireAuth, coachExerciseStatsRouter({ db: deps.db }));
  app.use(
    '/coach',
    deps.requireAuth,
    coachFeedbackRouter({ billingEnforced, contentBlocked, db: deps.db }),
  );
  app.use('/coach', deps.requireAuth, coachInviteCodesRouter({ db: deps.db }));
  app.use(
    '/coach',
    deps.requireAuth,
    coachBindRequestsRouter({
      billingEnforced,
      injuryConsentEnforced,
      db: deps.db,
      logger: deps.logger,
      pushEnabled: deps.config.PUSH_ENABLED,
    }),
  );
  app.use('/coach', deps.requireAuth, coachEvaluationsRouter({ db: deps.db }));
  app.use('/coach', deps.requireAuth, coachOneRmRouter({ db: deps.db }));
  app.use('/coach', deps.requireAuth, coachSignalsRouter({ db: deps.db, logger: deps.logger }));
  app.use('/student', deps.requireAuth, studentRouter(deps.db), appFeedbackRouter(deps));
  app.post(sitePath, ...siteCounts(deps));
  // Analytics ingest (SPEC 008). optional-auth (NOT requireAuth): pre-login
  // onboarding events must not 401. The whole /events surface is exempt from the
  // global per-IP limiter and carries its own anon_id-keyed fail-open limiter.
  app.use(
    '/events',
    createOptionalAuth(deps.config, deps.isSuspended),
    eventsRouter({ db: deps.db, logger: deps.logger, config: deps.config }),
  );
  app.use(
    '/uploads',
    deps.requireAuth,
    uploadsRouter({
      billingEnforced,
      db: deps.db,
      logger: deps.logger,
      oss: deps.oss,
      pushEnabled: deps.config.PUSH_ENABLED,
    }),
  );
  app.use(
    '/videos',
    deps.requireAuth,
    videoMarkersRouter({
      billingEnforced,
      contentBlocked,
      db: deps.db,
      oss: deps.oss,
      logger: deps.logger,
    }),
  );
}
