import type { PreferredLocale } from '../i18n/locale';
import type { UserRole } from '../db/types';

declare global {
  namespace Express {
    interface Request {
      locale?: PreferredLocale;
      id?: string;
      accessTokenIat?: number;
      // Attribution only. Never used by authorization or role checks.
      auditActor?: { id: string; role: UserRole | 'reviewer' };
      user?: {
        id: string;
        role: UserRole;
      };
    }
  }
}

export {};
