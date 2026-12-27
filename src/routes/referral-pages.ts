import { Router } from 'express';
import type { Kysely } from 'kysely';
import type { Config } from '../config';
import type { Database } from '../db/types';
import { findReferrer } from '../services/referral/codes';
import { quotaUsed } from '../services/referral/ledger';
import { indexTemplate, withShareCard, type ShareCard } from './share-page';

const campaign: ShareCard = {
  title: '教练享专属折扣，你享现金返现',
  description: '教练首次付费起，连续 3 次付费，你每次得实付金额的 10% 返现',
};
const closed: ShareCard = { title: 'MeetPR', description: '活动暂未开放' };
const trial: ShareCard = {
  title: '带学员练力量举，首月免费',
  description: '首月免费，之后原价',
};

async function claimCard(db: Kysely<Database>, config: Config, code: string): Promise<ShareCard> {
  const referrer = config.REFERRAL_ENABLED
    ? await findReferrer(db, code.trim().toUpperCase())
    : undefined;
  if (!referrer) return trial;
  const invitation = (referrer.name ?? '你的朋友') + ' 推荐你用 MeetPR';
  return (await quotaUsed(db)) < (config.REFERRAL_QUOTA ?? 20)
    ? { title: invitation, description: '首月免费，次月 8 折，第三个月 9 折' }
    : { title: trial.title, description: invitation };
}

/** Share cards for the referral pages. Any failure falls through to the plain web app. */
export function referralPagesRouter(webDir: string, db: Kysely<Database>, config: Config) {
  const router = Router();
  const template = indexTemplate(webDir);
  router.get(['/referral', '/referral/me', '/r/:code'], (req, res, next) => {
    if (req.accepts(['json', 'html']) !== 'html') {
      next();
      return;
    }
    const code = req.params.code;
    const card = async () => {
      if (code !== undefined) return claimCard(db, config, code);
      return config.REFERRAL_ENABLED ? campaign : closed;
    };
    Promise.all([template(), card()]).then(
      ([page, content]) => {
        res.set('Cache-Control', 'no-cache').type('html').send(withShareCard(page, content));
      },
      () => {
        next();
      },
    );
  });
  return router;
}
