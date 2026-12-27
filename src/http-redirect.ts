import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { Config } from './config';
import type { Logger } from './logger';

const HOST = 'app.meetpr.cn';

function isAppHost(req: IncomingMessage): boolean {
  return req.headers.host?.replace(/:\d+$/, '').replace(/\.$/, '').toLowerCase() === HOST;
}

function redirectPath(target = ''): string {
  if (!target.startsWith('/') || /[^\x21-\x7e]/.test(target)) return '/';
  return target.replace(/^[/\\]+/, '/');
}

function respond(req: IncomingMessage, res: ServerResponse): void {
  const canRedirect = req.method === 'GET' || req.method === 'HEAD';
  if (!canRedirect) res.setHeader('Connection', 'close');

  if (!isAppHost(req)) {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 2 });
    res.end('ok');
    return;
  }
  if (!canRedirect) {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  res.writeHead(301, {
    Location: 'https://' + HOST + redirectPath(req.url),
    'Cache-Control': 'public, max-age=3600',
  });
  res.end();
}

export function createHttpRedirectServer(): Server {
  const server = createServer(
    {
      requireHostHeader: false, // Private health checks can omit Host.
      headersTimeout: 5_000,
      requestTimeout: 10_000,
      connectionsCheckingInterval: 1_000,
      keepAliveTimeout: 2_000,
    },
    respond,
  );
  server.on('checkContinue', respond);
  server.on('checkExpectation', respond);
  // Node detaches CONNECT, including its socket error handler. A pipelined
  // response may still own the socket, so never assign a new ServerResponse.
  server.on('connect', (req, socket) => {
    const destroy = (): void => {
      socket.destroy();
    };
    socket.on('error', destroy);
    const reply = isAppHost(req)
      ? 'HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
      : 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok';
    socket.end(reply, destroy);
  });
  return server;
}

export function startHttpRedirect({
  config,
  logger,
}: {
  config: Pick<Config, 'PORT' | 'HTTP_REDIRECT_PORT'>;
  logger: Logger;
}): Server | null {
  const value = config.HTTP_REDIRECT_PORT;
  if (!value) return null;

  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535 || port === config.PORT) {
    logger.warn({}, 'http_redirect_invalid_port');
    return null;
  }

  const onError = (err: unknown): void => {
    logger.warn({ err, port }, 'http_redirect_listen_error');
  };
  try {
    const server = createHttpRedirectServer();
    server.on('error', onError);
    server.once('listening', () => {
      logger.info({ port }, 'http_redirect_listening');
    });
    return server.listen(port);
  } catch (err) {
    onError(err);
    return null;
  }
}

export function stopHttpRedirect(server: Server | null, logger: Logger): void {
  if (!server?.listening) return;
  try {
    // Node 22 also drops idle keep-alive connections on close. Never wait for active ones.
    server.close((err) => {
      if (err) logger.warn({ err }, 'http_redirect_close_error');
      else logger.info({}, 'http_redirect_closed');
    });
  } catch (err) {
    logger.warn({ err }, 'http_redirect_close_error');
  }
}
