import { Router, type Router as ExpressRouter } from 'express';
import rateLimit from 'express-rate-limit';
import { findReferrer } from '../services/referral/codes';
import { quotaUsed } from '../services/referral/ledger';
import type { VipDeps } from '../services/vip/orders';
import { route } from './http';

export function publicReferralRouter({ db, config }: VipDeps): ExpressRouter {
  const router = Router();
  async function quota() {
    const total = config.REFERRAL_QUOTA ?? 20;
    return { total, left: Math.max(0, total - (await quotaUsed(db))) };
  }
  router.get(
    ['/', '/:code'],
    (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    },
    rateLimit({
      windowMs: 60000,
      limit: 60,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'rate_limited' },
    }),
    route(async (req, res) => {
      const enabled = config.REFERRAL_ENABLED === true;
      if (req.params.code === undefined) {
        res.json({ enabled, quota: enabled ? await quota() : null });
        return;
      }
      const owner = enabled
        ? await findReferrer(db, req.params.code.trim().toUpperCase())
        : undefined;
      res.json({
        valid: !!owner,
        referrerName: owner?.name ?? null,
        quota: owner ? await quota() : null,
      });
    }),
  );
  return router;
}
