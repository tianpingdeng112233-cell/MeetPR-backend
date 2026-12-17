import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Kysely } from 'kysely';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import type { Database } from '../src/db/types';
import { parseArgs } from 'node:util';
import { z } from 'zod';

function parseOptions(args: string[], env: NodeJS.ProcessEnv) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      'database-url-env': { type: 'string' },
      'user-id': { type: 'string' },
      email: { type: 'string' },
      phone: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      'out-dir': { type: 'string' },
      operator: { type: 'string' },
    },
  });
  const flags = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (flags.length !== new Set(flags).size) throw new Error('Duplicate export argument');
  const key = values['database-url-env'];
  if (
    !key ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
    !Object.hasOwn(env, key) ||
    !env[key]?.trim()
  )
    throw new Error('Explicit --database-url-env required');
  const databaseUrl = env[key];
  if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl) || !new URL(databaseUrl).hostname)
    throw new Error('Invalid database URL');
  const input = z
    .object({
      'user-id': z.string().uuid().optional(),
      email: z.string().email().toLowerCase().optional(),
      phone: z
        .string()
        .regex(/^\+?\d{6,15}$/)
        .optional(),
      from: z
        .string()
        .datetime({ offset: true })
        .transform((value) => new Date(value)),
      to: z
        .string()
        .datetime({ offset: true })
        .transform((value) => new Date(value)),
      'out-dir': z.string().trim().min(1),
      operator: z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u),
    })
    .parse(values);
  if (
    [input['user-id'], input.email, input.phone].filter(Boolean).length !== 1 ||
    !(input.from < input.to)
  )
    throw new Error('One user and a valid time interval required');
  return { ...input, databaseUrl };
}

type Options = ReturnType<typeof parseOptions>;

async function collectRecords(db: Kysely<Database>, options: Options) {
  const { from, to, email, phone, 'user-id': userId } = options;
  let lookup = db
    .selectFrom('users')
    .select(['id', 'role', 'email', 'phone', 'created_at', 'email_verified_at']);
  if (email) lookup = lookup.where((eb) => eb(eb.fn('lower', ['email']), '=', email));
  else if (phone) lookup = lookup.where('phone', '=', phone);
  else if (userId) lookup = lookup.where('id', '=', userId);
  else throw new Error('Missing account selector');
  const accounts = await lookup.limit(2).execute();
  if (accounts.length > 1) throw new Error('Ambiguous account. Use --user-id');
  const account = accounts[0] ?? null;
  // Identifiers survive account deletion in the audit tables only.
  const id = account?.id ?? options['user-id'];
  if (!id) throw new Error('No matching account');
  const bindings = await db
    .selectFrom('bind_requests')
    .select([
      'id',
      'coach_id',
      'student_id',
      'status',
      'submitted_at',
      'responded_at',
      'ended_at',
      'service_until',
    ])
    .where((eb) => eb.or([eb('coach_id', '=', id), eb('student_id', '=', id)]))
    .where('submitted_at', '>=', from)
    .where('submitted_at', '<', to)
    .orderBy('submitted_at')
    .execute();
  const operations = await db
    .selectFrom('user_operation_logs')
    .selectAll()
    .where('user_id', '=', id)
    .where('occurred_at', '>=', from)
    .where('occurred_at', '<', to)
    .orderBy('occurred_at')
    .execute();
  const messages = await db
    .selectFrom('messages as m')
    .innerJoin('conversations as c', 'c.id', 'm.conversation_id')
    .leftJoin('attachments as image', 'image.id', 'm.attachment_id')
    .leftJoin('attachments as video', 'video.id', 'm.video_id')
    .select([
      'm.id',
      'm.conversation_id',
      'c.coach_id',
      'c.student_id',
      'm.sender_id',
      'm.kind',
      'm.body',
      'm.created_at',
      'm.removed_at',
      'image.oss_key as image_key',
      'video.oss_key as video_key',
    ])
    .where((eb) => eb.or([eb('c.coach_id', '=', id), eb('c.student_id', '=', id)]))
    .where('m.created_at', '>=', from)
    .where('m.created_at', '<', to)
    .orderBy('m.created_at')
    .orderBy('m.seq')
    .execute();
  const feedback = await db
    .selectFrom('feedback as f')
    .leftJoin('attachments as video', 'video.id', 'f.video_id')
    .select([
      'f.id',
      'f.coach_id',
      'f.student_id',
      'f.text',
      'f.posted_at',
      'f.removed_at',
      'video.oss_key as video_key',
    ])
    .where((eb) => eb.or([eb('f.coach_id', '=', id), eb('f.student_id', '=', id)]))
    .where('f.posted_at', '>=', from)
    .where('f.posted_at', '<', to)
    .orderBy('f.posted_at')
    .execute();
  const reports = await db
    .selectFrom('content_reports')
    .selectAll()
    .where((eb) => eb.or([eb('reporter_id', '=', id), eb('reported_id', '=', id)]))
    .where('created_at', '>=', from)
    .where('created_at', '<', to)
    .orderBy('created_at')
    .execute();
  const reportItems = await db
    .selectFrom('content_report_items as i')
    .innerJoin('content_reports as r', 'r.id', 'i.report_id')
    .select(['i.report_id', 'i.kind', 'i.item_id'])
    .where((eb) => eb.or([eb('r.reporter_id', '=', id), eb('r.reported_id', '=', id)]))
    .where('r.created_at', '>=', from)
    .where('r.created_at', '<', to)
    .execute();
  const actions = await db
    .selectFrom('account_action_history as a')
    .leftJoin('content_reports as r', 'r.id', 'a.report_id')
    .selectAll('a')
    .where((eb) =>
      eb.or([
        eb('a.target_user_id', '=', id),
        eb('r.reporter_id', '=', id),
        eb('a.actor_id', '=', id),
      ]),
    )
    .where('a.occurred_at', '>=', from)
    .where('a.occurred_at', '<', to)
    .orderBy('a.occurred_at')
    .execute();
  if (!account && !operations.length && !actions.length) throw new Error('No matching records');
  return {
    user_id: id,
    account,
    bindings,
    operations,
    messages,
    feedback,
    reports,
    reportItems,
    actions,
  };
}

export async function exportUserRecords(
  args: string[],
  env: NodeJS.ProcessEnv,
  connect: (url: string) => Kysely<Database> = (url) =>
    createDb(createPool(url, {}, env.DATABASE_CA_CERT)),
) {
  const options = parseOptions(args, env);
  const db = connect(options.databaseUrl);
  try {
    const records = await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => collectRecords(trx, options));
    const { operator, from, to } = options;
    const exportedAt = new Date().toISOString();
    const name = 'user-records-' + operator + '-' + exportedAt.replace(/:/g, '-') + '.json';
    await mkdir(options['out-dir'], { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(options['out-dir'], name),
      JSON.stringify({ operator, exportedAt, from, to, ...records }, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    return name;
  } finally {
    await db.destroy();
  }
}

if (require.main === module) {
  void exportUserRecords(process.argv.slice(2), process.env).then(
    (name) => console.log(name),
    () => {
      console.error(
        'Export failed. Require --database-url-env NAME, one of --user-id/--email/--phone, --from and --to (ISO timestamps), --operator and --out-dir. If ambiguous use --user-id.',
      );
      process.exitCode = 1;
    },
  );
}
