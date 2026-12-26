import { Router } from 'express';
import type { Kysely } from 'kysely';
import type { Config } from '../config';
import type { Database } from '../db/types';
import { findReferrer } from '../services/referral/codes';
import { quotaUsed } from '../services/referral/ledger';
import { indexTemplate, withShareCard, type ShareCard } from './share-page';

const campaign: ShareCard = {
  title: '推荐教练用 MeetPR，他付费，你拿 10%',
  description: '教练第 1 次付费 8 折，第 2 次付费 9 折',
};
const closed: ShareCard = { title: 'MeetPR', description: '活动暂未开放' };
const trial: ShareCard = {
  title: '带学员练力量举，先免费用 30 天',
  description: '试用 30 天 ¥0，之后每月 ¥249 起',
};

async function claimCard(db: Kysely<Database>, config: Config, code: string): Promise<ShareCard> {
  const referrer = config.REFERRAL_ENABLED
    ? await findReferrer(db, code.trim().toUpperCase())
    : undefined;
  if (!referrer) return trial;
  const invitation = (referrer.name ?? '你的朋友') + ' 推荐你用 MeetPR';
  return (await quotaUsed(db)) < (config.REFERRAL_QUOTA ?? 20)
    ? { title: invitation, description: '免费用 30 天，第 1 次付费 8 折，第 2 次付费 9 折' }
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
