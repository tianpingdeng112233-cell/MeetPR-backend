import path from 'node:path';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { Config } from '../config';

export function redirectToCoach(req: Request, res: Response): void {
  const queryStart = req.originalUrl.indexOf('?');
  const query = queryStart === -1 ? '' : req.originalUrl.slice(queryStart);
  res
    .status(301)
    .set('Location', '/coach' + query)
    .end();
}

/** These SPA entries share /coach with authenticated API routes. */
export function coachOnboardingPagesRouter(
  config: Pick<Config, 'COACH_ONBOARDING_ENABLED' | 'COACH_SELF_SIGNUP_ENABLED'>,
) {
  const router = Router();
  const pagesEnabled =
    config.COACH_ONBOARDING_ENABLED === true || config.COACH_SELF_SIGNUP_ENABLED === true;
  const servePage: RequestHandler = (req, res, next) => {
    if (!pagesEnabled || req.accepts(['json', 'html']) !== 'html') {
      next();
      return;
    }
    res.sendFile(path.resolve(process.cwd(), 'web/index.html'), (error: Error | undefined) => {
      if (error) next(error);
    });
  };
  router.get('/coach/welcome', (req, res, next) => {
    // Express also matches other casings and a trailing slash; keep their SPA behavior.
    if (req.path === '/coach/welcome') redirectToCoach(req, res);
    else servePage(req, res, next);
  });
  const pages = ['/coach', '/coach/register', '/coach/set-password', '/coach/login'];
  if (config.COACH_SELF_SIGNUP_ENABLED) pages.push('/coach/reset', '/coach/phone');
  router.get(pages, servePage);
  return router;
}
