import { z } from 'zod';

const BooleanEnvSchema = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();

const OptionalEmail = z
  .string()
  .trim()
  .pipe(z.union([z.literal(''), z.string().email()]))
  .optional();

const HttpsUrlSchema = z
  .string()
  .url()
  .refine((value) => new URL(value).protocol === 'https:', {
    message: 'must use https',
  });

const SelfSignupRolesSchema = z
  .string()
  .refine(
    (value) =>
      value
        .split(',')
        .map((role) => role.trim())
        .filter(Boolean)
        .every((role) => role === 'coached_student' || role === 'self_train_student'),
    { message: 'SELF_SIGNUP_ROLES may only contain student roles' },
  )
  .optional();

export const WechatCredentials = z.object({
  WECHAT_MCH_ID: z.string(),
  WECHAT_APP_ID: z.string(),
  WECHAT_API_V3_KEY: z.string(),
  WECHAT_CERT_SERIAL: z.string(),
  WECHAT_MERCHANT_PRIVATE_KEY: z.string(),
  WECHAT_PLATFORM_KEY_ID: z.string(),
  WECHAT_PLATFORM_PUBLIC_KEY: z.string(),
});
export const AlipayCredentials = z.object({
  ALIPAY_APP_ID: z.string(),
  ALIPAY_SELLER_ID: z.string(),
  ALIPAY_APP_PRIVATE_KEY: z.string(),
  ALIPAY_PUBLIC_KEY: z.string(),
});

export const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    // Validate only after the main listener is up so a bad redirect port cannot block startup.
    HTTP_REDIRECT_PORT: z.string().optional(),
    MIN_IOS_BUILD: z.coerce.number().int().nonnegative().default(0),
    MIN_ANDROID_VERSION_CODE: z.coerce.number().int().nonnegative().default(0),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be >= 32 chars'),
    JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be >= 32 chars'),
    JWT_ACCESS_TTL: z.string().default('15m'),
    JWT_REFRESH_TTL: z.string().default('30d'),
    // These are deliberately optional so existing local/test configs keep the
    // stable defaults below. Production can pin them explicitly for rotation.
    JWT_ISSUER: z.string().min(1).optional(),
    JWT_AUDIENCE: z.string().min(1).optional(),
    // Accept tokens minted before the typ/aud/iss claims existed. Defaults on so
    // a deploy does not force-log-out every existing session; signature and
    // expiry are always enforced. Set to 'false' once the fleet has rotated.
    AUTH_ALLOW_LEGACY_TOKENS: BooleanEnvSchema,
    LOG_LEVEL: z
      .enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace'])
      .default('info'),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
    // Dedicated limiter for /events + /events/feedback (keyed on anon_id, fail-open).
    // Wide by design: internal beta n<50, and fail-open never 429s a real user.
    EVENTS_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    EVENTS_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
    // Analytics kill-switch (GET /events/config). NOT z.coerce.boolean(): that runs
    // JS Boolean(), so "false"/"0" both coerce to true and the switch never turns
    // off. enum + explicit transform is the only correct off path (SPEC §11).
    ANALYTICS_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    SIGNALS_CRON_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    PUSH_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    DAY_COMPLETION_V2_ENABLED: BooleanEnvSchema.default('false'),
    SILENT_COMPLETION_LEAVES_OPEN: BooleanEnvSchema.default('false'),
    PLAN_REST_DAYS_ENABLED: BooleanEnvSchema,
    STUDENT_WEEK_DATES_ENABLED: BooleanEnvSchema.default('false'),
    STUDENT_DAY_SKIP_ENABLED: BooleanEnvSchema.default('false'),
    COACH_PLAN_SHIFT_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    PUSH_DAILY_DIGEST_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    APNS_KEY: z.string().min(1).optional(),
    APNS_KEY_ID: z.string().min(1).optional(),
    APNS_TEAM_ID: z.string().min(1).optional(),
    APNS_BUNDLE_ID: z.string().min(1).optional(),
    APNS_ENV: z.enum(['sandbox', 'production']).optional(),
    ANALYTICS_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
    CORS_ORIGIN: z.string().default('*'),
    CLIENT_PORT_HEADERS: z
      .string()
      .regex(/^[A-Za-z0-9-]+(?:\s*,\s*[A-Za-z0-9-]+)*$/)
      .optional(),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    // Production is closed by default. A small invite/allowlist cohort may
    // explicitly opt in, but coach accounts must always be pre-provisioned.
    REGISTRATION_ENABLED: BooleanEnvSchema,
    REGISTRATION_ALLOWLIST: z.string().optional(),
    // Global identity providers are opt-in. Omitting every setting leaves the
    // existing phone paths fully operational while new registration fails shut.
    SELF_SIGNUP_ROLES: SelfSignupRolesSchema,
    APPLE_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_CLIENT_ID: z.string().optional(),
    EMAIL_SIGNUP_VERIFICATION: z.enum(['off', 'required']).default('off'),
    SMS_PROVIDER: z.enum(['stub', 'aliyun']).default('stub'),
    ALIYUN_SMS_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
    ALIYUN_SMS_ACCESS_KEY_SECRET: z.string().trim().min(1).optional(),
    ALIYUN_SMS_SIGN_NAME: z.string().trim().min(1).optional(),
    ALIYUN_SMS_TEMPLATE_CODE: z.string().trim().min(1).optional(),
    COACH_REVIEWS_ENABLED: BooleanEnvSchema,
    COACH_REVIEWS_CONTACT: z.string().max(1000).default(''),
    REFERRAL_ENABLED: BooleanEnvSchema.default('false'),
    VIP_KEEP_FREE_DAYS: BooleanEnvSchema.default('false'),
    REFERRAL_QUOTA: z.coerce.number().int().nonnegative().safe().default(20),
    PAYMENT_PROVIDER: z.enum(['stub', 'live']).default('stub'),
    ...WechatCredentials.partial().shape,
    ...AlipayCredentials.partial().shape,
    COACH_SELF_SIGNUP_ENABLED: BooleanEnvSchema.default('false'),
    STUDENT_SMS_DAILY_CAP: z.coerce.number().int().positive().max(2147483647).default(500),
    STUDENT_PHONE_AUTH_ENABLED: BooleanEnvSchema.default('false'),
    TRIAL_LEDGER_KEY: z.string().optional(),
    COACH_BILLING_ENFORCED: BooleanEnvSchema.default('false'),
    INJURY_CONSENT_ENFORCED: BooleanEnvSchema.default('false'),
    COACH_ONBOARDING_ENABLED: BooleanEnvSchema,
    COACH_ONBOARDING_URL: z.string().url().optional(),
    MAIL_LOCALE: z.enum(['en', 'zh']).default('en'),
    MAIL_PROVIDER: z.enum(['resend', 'aliyun']).default('resend'),
    ALIYUN_MAIL_SMTP_PASSWORD: z.string().min(1).optional(),
    RESEND_API_KEY: z.string().min(1).optional(),
    DEEPSEEK_API_KEY: z.string().trim().optional(),
    DEEPSEEK_BASE_URL: HttpsUrlSchema.optional(),
    DEEPSEEK_MODEL: z.string().trim().min(1).optional(),
    PLAN_IMPORT_DEBUG_DIR: z.string().trim().min(1).optional(),
    CONTACT_NOTIFY_EMAIL: OptionalEmail,
    FEEDBACK_NOTIFY_EMAIL: OptionalEmail,
    REPORT_NOTIFY_EMAIL: z.string().email().optional(),
    EMAIL_FROM: z.string().min(1).optional(),
    SIWA_KEY_ID: z.string().min(1).optional(),
    SIWA_TEAM_ID: z.string().min(1).optional(),
    SIWA_PRIVATE_KEY: z.string().min(1).optional(),
    // Go-live blocker, off by default. Enable only once the business license,
    // ICP filing, and domain TLS are ready. When true, the app enforces HTTPS
    // (426 + HSTS) and the production checks below reject an incomplete setup.
    FORCE_HTTPS: BooleanEnvSchema,
    // Public TLS is terminated outside this process. This value documents the
    // canonical external endpoint and makes an incomplete production setup fail
    // at boot instead of silently serving credentials over a raw IP/HTTP URL.
    PUBLIC_BASE_URL: HttpsUrlSchema.optional(),
    // Selects the storage implementation without changing the legacy OSS default.
    STORAGE_BACKEND: z.enum(['oss', 's3']).default('oss'),
    // OSS credentials are optional: local dev runs without them and /uploads/* responds 503.
    OSS_ACCESS_KEY_ID: z.string().min(1).optional(),
    OSS_ACCESS_KEY_SECRET: z.string().min(1).optional(),
    OSS_BUCKET: z.string().min(1).optional(),
    OSS_REGION: z.string().min(1).optional(),
    OSS_ENDPOINT: z.string().min(1).optional(),
    OSS_ACCELERATE_ENDPOINT: z.string().min(1).optional(),
    // Private-CA managed Postgres (DO App Platform binds ${db.CA_CERT}).
    DATABASE_CA_CERT: z.string().min(1).optional(),
    // S3-compatible credentials are likewise optional. Selecting S3 with an
    // incomplete set leaves uploads disabled instead of failing application boot.
    S3_ENDPOINT: z.string().min(1).optional(),
    S3_REGION: z.string().min(1).optional(),
    S3_BUCKET: z.string().min(1).optional(),
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  })
  .superRefine((config, ctx) => {
    if (config.STUDENT_PHONE_AUTH_ENABLED) {
      if (!config.TRIAL_LEDGER_KEY?.trim())
        ctx.addIssue({
          code: 'custom',
          path: ['TRIAL_LEDGER_KEY'],
          message: 'Required for student phone auth',
        });
      if (config.NODE_ENV === 'production' && config.SMS_PROVIDER === 'stub')
        ctx.addIssue({
          code: 'custom',
          path: ['SMS_PROVIDER'],
          message: 'Student phone auth requires SMS delivery in production',
        });
    }
    if (config.COACH_SELF_SIGNUP_ENABLED && !config.TRIAL_LEDGER_KEY?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRIAL_LEDGER_KEY'],
        message: 'Required for coach self signup',
      });
    }
    if (
      config.NODE_ENV === 'production' &&
      config.COACH_SELF_SIGNUP_ENABLED &&
      config.SMS_PROVIDER === 'stub'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: 'Coach self signup requires SMS delivery in production',
      });
    }
    if (config.JWT_ACCESS_SECRET === config.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_SECRET'],
        message: 'JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET',
      });
    }

    if (config.PUSH_ENABLED) {
      const requiredApnsFields = [
        'APNS_KEY',
        'APNS_KEY_ID',
        'APNS_TEAM_ID',
        'APNS_BUNDLE_ID',
        'APNS_ENV',
      ] as const;
      for (const field of requiredApnsFields) {
        if (config[field] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when PUSH_ENABLED=true`,
          });
        }
      }
    }

    const resendFields = ['RESEND_API_KEY', 'EMAIL_FROM'] as const;
    const requiredMailFields = config.MAIL_PROVIDER === 'resend' ? resendFields : [];
    if (config.MAIL_PROVIDER === 'aliyun') {
      for (const field of ['ALIYUN_MAIL_SMTP_PASSWORD', 'EMAIL_FROM'] as const) {
        if (!config[field]?.trim())
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: field + ' is required when MAIL_PROVIDER=aliyun',
          });
      }
      if (config.EMAIL_FROM && !z.string().email().safeParse(config.EMAIL_FROM).success)
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_FROM'],
          message: 'EMAIL_FROM must be the DirectMail sender address',
        });
    }
    if (config.COACH_ONBOARDING_ENABLED === true) {
      for (const field of [...requiredMailFields, 'COACH_ONBOARDING_URL'] as const) {
        if (!config[field])
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when coach onboarding is enabled`,
          });
      }
    }
    if (config.EMAIL_SIGNUP_VERIFICATION === 'required') {
      for (const field of requiredMailFields) {
        if (config[field] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when EMAIL_SIGNUP_VERIFICATION=required`,
          });
        }
      }
    }

    if (config.SMS_PROVIDER === 'aliyun') {
      for (const field of [
        'ALIYUN_SMS_ACCESS_KEY_ID',
        'ALIYUN_SMS_ACCESS_KEY_SECRET',
        'ALIYUN_SMS_SIGN_NAME',
        'ALIYUN_SMS_TEMPLATE_CODE',
      ] as const) {
        if (config[field] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${field} is required when SMS_PROVIDER=aliyun`,
          });
        }
      }
    }

    if (config.PAYMENT_PROVIDER === 'live') {
      for (const key of [
        ...WechatCredentials.keyof().options,
        ...AlipayCredentials.keyof().options,
      ]) {
        if (!config[key]?.trim())
          ctx.addIssue({ code: 'custom', path: [key], message: 'Required for live payments' });
      }
      if (Buffer.byteLength(config.WECHAT_API_V3_KEY ?? '') !== 32)
        ctx.addIssue({ code: 'custom', path: ['WECHAT_API_V3_KEY'], message: 'Expected 32 bytes' });
    }
    if (config.NODE_ENV !== 'production') return;
    if (config.COACH_BILLING_ENFORCED && config.PAYMENT_PROVIDER === 'stub')
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_PROVIDER'],
        message: 'Live payments required with production billing',
      });

    if (config.COACH_REVIEWS_ENABLED === true && config.SMS_PROVIDER === 'stub') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMS_PROVIDER'],
        message: 'SMS_PROVIDER must be aliyun when production coach reviews are enabled',
      });
    }

    if (config.PLAN_IMPORT_DEBUG_DIR !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PLAN_IMPORT_DEBUG_DIR'],
        message: 'PLAN_IMPORT_DEBUG_DIR is dev-only and must be unset in production',
      });
    }

    // HTTPS is a go-live blocker, not an immediate deploy gate: these checks
    // only run once FORCE_HTTPS is switched on, so a pre-TLS production build
    // still boots.
    if (config.FORCE_HTTPS === true) {
      if (config.CORS_ORIGIN === '*' || config.CORS_ORIGIN.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ORIGIN'],
          message: 'CORS_ORIGIN must be an explicit HTTPS origin in production',
        });
      } else {
        for (const origin of config.CORS_ORIGIN.split(',').map((value) => value.trim())) {
          const parsed = HttpsUrlSchema.safeParse(origin);
          if (!parsed.success) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['CORS_ORIGIN'],
              message: 'every production CORS origin must use https',
            });
            break;
          }
        }
      }

      if (config.PUBLIC_BASE_URL === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PUBLIC_BASE_URL'],
          message: 'PUBLIC_BASE_URL must be an HTTPS URL in production',
        });
      }
      if (config.TRUST_PROXY < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TRUST_PROXY'],
          message: 'TRUST_PROXY must be at least 1 in production TLS deployments',
        });
      }
    }

    if (config.REGISTRATION_ENABLED === true && !hasRegistrationAllowlist(config)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REGISTRATION_ALLOWLIST'],
        message: 'REGISTRATION_ALLOWLIST is required when production registration is enabled',
      });
    }
  })
  .transform(({ GOOGLE_CLIENT_ID, ...config }) => {
    const clientIds = [
      ...new Set(
        (GOOGLE_CLIENT_ID ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    return {
      ...config,
      GOOGLE_CLIENT_IDS: clientIds.length > 0 ? clientIds : undefined,
    };
  });

type ParsedConfig = z.infer<typeof ConfigSchema>;

// Directly constructed Config objects predate the backend selector, rollout
// gate, and Google audience list. Keep these optional at DI boundaries while
// loadConfig materializes their defaults.
export type Config = Omit<
  ParsedConfig,
  | 'REFERRAL_ENABLED'
  | 'VIP_KEEP_FREE_DAYS'
  | 'REFERRAL_QUOTA'
  | 'PAYMENT_PROVIDER'
  | 'SMS_PROVIDER'
  | 'STORAGE_BACKEND'
  | 'STUDENT_SMS_DAILY_CAP'
  | 'STUDENT_PHONE_AUTH_ENABLED'
  | 'STUDENT_WEEK_DATES_ENABLED'
  | 'STUDENT_DAY_SKIP_ENABLED'
  | 'COACH_PLAN_SHIFT_ENABLED'
  | 'COACH_SELF_SIGNUP_ENABLED'
  | 'DAY_COMPLETION_V2_ENABLED'
  | 'SILENT_COMPLETION_LEAVES_OPEN'
  | 'COACH_BILLING_ENFORCED'
  | 'INJURY_CONSENT_ENFORCED'
  | 'GOOGLE_CLIENT_IDS'
  | 'EMAIL_SIGNUP_VERIFICATION'
  | 'MAIL_PROVIDER'
  | 'MAIL_LOCALE'
  | 'MIN_IOS_BUILD'
  | 'MIN_ANDROID_VERSION_CODE'
  | 'COACH_REVIEWS_CONTACT'
> & {
  REFERRAL_ENABLED?: boolean;
  VIP_KEEP_FREE_DAYS?: boolean;
  REFERRAL_QUOTA?: number;
  PAYMENT_PROVIDER?: ParsedConfig['PAYMENT_PROVIDER'];
  SMS_PROVIDER?: ParsedConfig['SMS_PROVIDER'];
  COACH_REVIEWS_CONTACT?: ParsedConfig['COACH_REVIEWS_CONTACT'];
  MIN_IOS_BUILD?: ParsedConfig['MIN_IOS_BUILD'];
  MIN_ANDROID_VERSION_CODE?: ParsedConfig['MIN_ANDROID_VERSION_CODE'];
  EMAIL_SIGNUP_VERIFICATION?: ParsedConfig['EMAIL_SIGNUP_VERIFICATION'];
  MAIL_PROVIDER?: ParsedConfig['MAIL_PROVIDER'];
  MAIL_LOCALE?: ParsedConfig['MAIL_LOCALE'];
  STORAGE_BACKEND?: ParsedConfig['STORAGE_BACKEND'];
  COACH_SELF_SIGNUP_ENABLED?: boolean;
  DAY_COMPLETION_V2_ENABLED?: boolean;
  SILENT_COMPLETION_LEAVES_OPEN?: boolean;
  COACH_BILLING_ENFORCED?: boolean;
  INJURY_CONSENT_ENFORCED?: boolean;
  STUDENT_SMS_DAILY_CAP?: number;
  STUDENT_PHONE_AUTH_ENABLED?: boolean;
  STUDENT_WEEK_DATES_ENABLED?: boolean;
  STUDENT_DAY_SKIP_ENABLED?: boolean;
  COACH_PLAN_SHIFT_ENABLED?: ParsedConfig['COACH_PLAN_SHIFT_ENABLED'];
  GOOGLE_CLIENT_IDS?: ParsedConfig['GOOGLE_CLIENT_IDS'];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return ConfigSchema.parse(env);
}

export const DEFAULT_JWT_ISSUER = 'meetpr-api';
export const DEFAULT_JWT_AUDIENCE = 'meetpr-client';

export function jwtIssuer(config: Pick<Config, 'JWT_ISSUER'>): string {
  return config.JWT_ISSUER ?? DEFAULT_JWT_ISSUER;
}

export function jwtAudience(config: Pick<Config, 'JWT_AUDIENCE'>): string {
  return config.JWT_AUDIENCE ?? DEFAULT_JWT_AUDIENCE;
}

export function allowLegacyTokens(config: Pick<Config, 'AUTH_ALLOW_LEGACY_TOKENS'>): boolean {
  return config.AUTH_ALLOW_LEGACY_TOKENS ?? true;
}

export function isRegistrationEnabled(
  config: Pick<Config, 'NODE_ENV' | 'REGISTRATION_ENABLED'>,
): boolean {
  return config.REGISTRATION_ENABLED ?? config.NODE_ENV !== 'production';
}

export function registrationAllowlist(
  config: Pick<Config, 'REGISTRATION_ALLOWLIST'>,
): ReadonlySet<string> {
  return new Set(
    (config.REGISTRATION_ALLOWLIST ?? '')
      .split(',')
      .map((phone) => phone.trim())
      .filter((phone) => phone.length > 0),
  );
}

export function selfSignupRoles(
  config: Pick<Config, 'SELF_SIGNUP_ROLES'>,
): ReadonlySet<'coached_student' | 'self_train_student'> {
  return new Set(
    (config.SELF_SIGNUP_ROLES ?? '')
      .split(',')
      .map((role) => role.trim())
      .filter(
        (role): role is 'coached_student' | 'self_train_student' =>
          role === 'coached_student' || role === 'self_train_student',
      ),
  );
}

function hasRegistrationAllowlist(config: Pick<Config, 'REGISTRATION_ALLOWLIST'>): boolean {
  return registrationAllowlist(config).size > 0;
}
