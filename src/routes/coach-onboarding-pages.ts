import path from 'node:path';
import { Router } from 'express';

/** These SPA entries share /coach with authenticated API routes. */
export function coachOnboardingPagesRouter(selfSignup = false) {
  const router = Router();
  const pages = [
    '/coach',
    '/coach/register',
    '/coach/set-password',
    '/coach/welcome',
    '/coach/login',
  ];
  if (selfSignup) pages.push('/coach/reset', '/coach/phone');
  router.get(pages, (req, res, next) => {
    if (req.accepts(['json', 'html']) !== 'html') {
      next();
      return;
    }
    res.sendFile(path.resolve(process.cwd(), 'web/index.html'), (error: Error | undefined) => {
      if (error) next(error);
    });
  });
  return router;
}
