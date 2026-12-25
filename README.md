# MeetPR Backend

Backend service for the MeetPR coaching app. Node.js 22 + TypeScript + Express + Postgres (via Kysely).

## Local setup

```bash
# Install pnpm via corepack (one-time)
corepack enable pnpm

# Install dependencies (also installs the husky pre-commit hook)
pnpm install

# Copy and edit env
cp .env.example .env

# Run dev server
pnpm dev
```

## Scripts

| Command             | What                    |
| ------------------- | ----------------------- |
| `pnpm dev`          | tsx watch mode          |
| `pnpm build`        | Compile to `dist/`      |
| `pnpm start`        | Run the compiled server |
| `pnpm typecheck`    | `tsc --noEmit`          |
| `pnpm lint`         | ESLint                  |
| `pnpm format:check` | Prettier check          |
| `pnpm format`       | Prettier write          |
| `pnpm test`         | Vitest (single run)     |
| `pnpm test:watch`   | Vitest (watch)          |

## API and deployment

Domestic coaches access the service at `https://app.meetpr.cn`. The load balancer terminates TLS on port 443. The HTTP endpoint at `http://121.40.160.241:3000` remains available for installed apps.

The service implements authentication, coach/student workflows, plans, set logs, uploads, chat, and notifications. Route registration lives in [`src/routes/`](src/routes/); request, response, and authorization contracts live in the corresponding [`specs/`](specs/). Protected routes enforce authentication and resource ownership.

Coach plan shifting extends the existing `POST/DELETE /plans/:id/shift` routes. Its `COACH_PLAN_SHIFT_ENABLED` gate defaults to `false`; the legacy student path remains compatible. Before enabling the coach path, follow [spec 045](specs/045-coach-plan-shift/SPEC.md) and the [0070 verification and rollout notes](docs/verification-0070-pg17-2026-09-14.md). Actual backup, migration, image, and gate evidence for the 2026-09-16 rollout lives in the [deployment record](docs/deployment-045-web101-53-2026-09-16.md).

With `DAY_COMPLETION_V2_ENABLED=true`, [spec 096](specs/096-finish-later/SPEC.md) adds `SILENT_COMPLETION_LEAVES_OPEN` (default `false`). When enabled, silent completion leaves unchecked sets open. Explicit `fill_remaining: true` still fills them. Deploy with the new flag off until both iOS and Android ship spec 135 and David approves activation. Turning it off restores automatic filling for future silent completions only. No migration or backfill is needed.

`staging` is the integration branch. A merge does not apply database migrations or deploy an image. Deployment requires the exact SHA image to exist in the registry and the required migrations to be applied; [`deploy-staging.yml`](.github/workflows/deploy-staging.yml) then rolls that image. Record actual migration and deployment results in [`db/MIGRATIONS-APPLIED.md`](db/MIGRATIONS-APPLIED.md); the [global ledger](db/MIGRATIONS-APPLIED-GLOBAL.md) tracks its environment separately.

### Outbound mail

| Runtime variable            | Deployment value                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `MAIL_PROVIDER`             | `resend` (default, Global) or `aliyun` (domestic SAE).                                                                  |
| `ALIYUN_MAIL_SMTP_PASSWORD` | Sender-specific DirectMail SMTP password. Required together with `EMAIL_FROM` when `MAIL_PROVIDER=aliyun`.              |
| `FEEDBACK_NOTIFY_EMAIL`     | Set to `support@meetpr.cn` in production. An empty or omitted address stores feedback and logs a warning.               |
| `EMAIL_FROM`                | Verified sender for the selected provider. For Aliyun, use the bare DirectMail sender address (also the SMTP username). |
| `RESEND_API_KEY`            | Resend credential. Required for Resend when email signup verification or coach onboarding is enabled.                   |

## Knowledge base

The PRD, ADRs, and architecture decisions live in the Obsidian vault at:
`~/Brain/wiki/projects/MeetPR/`

Key docs:

- `~/Brain/wiki/projects/MeetPR/index.md` — entry point
- `~/Brain/wiki/projects/MeetPR/decisions/004-backend-selection.md` — backend stack ADR
- `~/Brain/wiki/projects/MeetPR/secrets-pointer.md` — pointer to credentials in password manager

## Engineering rules

- `CLAUDE.md` — engineer context, constraints, hard rules
- `AGENTS.md` — repository engineering rules
- `FOLLOWUPS.md` — session reminders
- `specs/` — one SPEC.md per PR

## License

Proprietary. Copyright 2026 David Deng. All rights reserved.
