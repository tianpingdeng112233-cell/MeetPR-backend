import { Router } from 'express';
import type { Kysely } from 'kysely';

import type { Database } from '../db/types';
import { findValidInvite } from '../handlers/public-invites';
import { indexTemplate, withShareCard } from './share-page';

/** Share metadata for the invitation SPA using the inviting coach when available. */
export function inviteLandingPagesRouter(webDir: string, db: Kysely<Database>) {
  const router = Router();
  const template = indexTemplate(webDir);

  router.get('/i/:code', (req, res, next) => {
    if (req.accepts(['json', 'html']) !== 'html') {
      next();
      return;
    }

    void template()
      .then(
        async (page) => {
          const code = req.params.code;
          // Same alphabet as handlers/invite-codes.ts and routes/public-invites.ts.
          // Current codes have 10 characters; also support the 8-character share format.
          const validFormat =
            (code.length === 8 || code.length === 10) &&
            /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]+$/.test(code);
          const invite = validFormat ? await findValidInvite(db, code) : undefined;
          const groupedCode = invite ? code.match(/.{1,4}/g)?.join(' ') : undefined;
          const coachName = Array.from(invite?.display_name?.trim() ?? '')
            .slice(0, 30)
            .join('');
          const title = `${coachName ? `${coachName} 教练` : '你的教练'}邀请你在 MeetPR 跟练训练计划`;
          const description = groupedCode
            ? `输入邀请码 ${groupedCode}，我排的计划直接同步到你手机`
            : '我排的计划直接同步到你手机';
          res.type('html').send(withShareCard(page, { title, description }));
        },
        () => {
          // Match the generic SPA fallback when the bundle is unavailable.
          next();
        },
      )
      .catch(next);
  });

  return router;
}
