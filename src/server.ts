import { config as loadDotenv } from 'dotenv';

if (process.env.NODE_ENV !== 'production') {
  loadDotenv();
}

import { SNAPSHOT_DEADLINE_MS } from './services/snapshot-cache';
import { createSuspensionCheck } from './services/account-suspension';
import { createApp } from './app';
import { loadConfig } from './config';
import { createDb } from './db/kysely';
import { createPool } from './db/pool';
import { startHttpRedirect, stopHttpRedirect } from './http-redirect';
import { createLogger } from './logger';
import { createRealtimeHub } from './realtime/hub';
import { attachRealtimeUpgrade } from './realtime/upgrade';
import { startActivityScheduler, startPushConsumerScheduler } from './jobs/scheduler';
import { startSetVideoDeletionScheduler } from './jobs/set-video-object-deletions';
import { createApnsClient } from './services/apns';
import { selectStorageService } from './services/storage-selector';

function main(): void {
  const config = loadConfig();
  const logger = createLogger(config);
  const pool = createPool(config.DATABASE_URL, {}, config.DATABASE_CA_CERT);
  const db = createDb(pool);
  const oss = selectStorageService(config);
  if (!oss) {
    logger.warn(
      {},
      config.STORAGE_BACKEND === 's3'
        ? 's3_not_configured_uploads_disabled'
        : 'oss_not_configured_uploads_disabled',
    );
  }
  const hub = createRealtimeHub({ logger });

  const snapshotPool = createPool(
    config.DATABASE_URL,
    {
      max: 2,
      connectionTimeoutMillis: SNAPSHOT_DEADLINE_MS,
      statement_timeout: SNAPSHOT_DEADLINE_MS,
    },
    config.DATABASE_CA_CERT,
  );
  snapshotPool.on('error', (err) => {
    logger.warn({ err }, 'snapshot_pool_idle_client_error');
  });
  // Best-effort audit inserts must not consume business or auth connections
  // while a log table is locked. Account decisions stay on the business transaction.
  const auditPool = createPool(
    config.DATABASE_URL,
    {
      max: 2,
      connectionTimeoutMillis: 1000,
      statement_timeout: 1000,
    },
    config.DATABASE_CA_CERT,
  );
  auditPool.on('error', () => {
    logger.warn('audit_pool_idle_client_error');
  });
  const auditDb = createDb(auditPool);
  const isSuspended = createSuspensionCheck(db, snapshotPool);
  const app = createApp({ auditDb, snapshotPool, isSuspended, config, logger, db, oss, hub });

  let redirect: ReturnType<typeof startHttpRedirect> = null;
  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, env: config.NODE_ENV }, 'server_listening');
    redirect = startHttpRedirect({ config, logger });
  });
  const wss = attachRealtimeUpgrade({ isSuspended, server, hub, config, logger });
  const scheduler = startActivityScheduler({ config, logger, db });
  const videoDeletionScheduler = oss ? startSetVideoDeletionScheduler(db, oss, logger) : null;
  const pushScheduler = startPushConsumerScheduler({
    config,
    logger,
    db,
    ...(config.PUSH_ENABLED ? { apnsClient: createApnsClient(config) } : {}),
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'server_shutdown_start');
    stopHttpRedirect(redirect, logger);
    scheduler?.stop();
    void videoDeletionScheduler?.stop();
    pushScheduler?.stop();
    wss.close();
    for (const socket of wss.clients) {
      socket.terminate();
    }
    server.close((closeErr) => {
      if (closeErr) {
        logger.error({ err: closeErr }, 'server_close_error');
      }
      Promise.all([pool.end(), snapshotPool.end(), auditDb.destroy()])
        .then(() => {
          logger.info({}, 'server_shutdown_complete');
          process.exit(closeErr ? 1 : 0);
        })
        .catch((poolErr: unknown) => {
          logger.error({ err: poolErr }, 'pool_close_error');
          process.exit(1);
        });
    });
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

try {
  main();
} catch (err) {
  console.error('fatal_startup_error', err);
  process.exit(1);
}
