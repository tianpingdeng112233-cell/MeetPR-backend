import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';

import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createHttpRedirectServer,
  startHttpRedirect,
  stopHttpRedirect,
} from '../../src/http-redirect';

describe('optional HTTP listener', () => {
  it.each([undefined, '', '0', '-1', '65536', '1.5', '3e3', '  ', 'foo', '3001', '03001'])(
    'skips HTTP_REDIRECT_PORT=%j and warns only for invalid settings',
    (value) => {
      const logger = pino({ level: 'silent' });
      const warn = vi.spyOn(logger, 'warn');
      const config = { PORT: 3001, HTTP_REDIRECT_PORT: value };
      expect(startHttpRedirect({ config, logger })).toBeNull();
      expect(warn).toHaveBeenCalledTimes(value ? 1 : 0);
    },
  );
});

async function listen(server: Server, port = 0): Promise<number> {
  server.listen(port);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP listener');
  return address.port;
}

it('keeps the main service responsive when the redirect port is occupied', async () => {
  const main = createServer((_req, res) => res.end('main'));
  const occupied = createServer();
  const logger = pino({ level: 'silent' });
  const warn = vi.spyOn(logger, 'warn');
  try {
    const PORT = await listen(main);
    const HTTP_REDIRECT_PORT = String(await listen(occupied));
    const redirect = startHttpRedirect({ config: { PORT, HTTP_REDIRECT_PORT }, logger });
    if (!redirect) throw new Error('expected a bind attempt');
    const [err] = await once(redirect, 'error');
    expect(err).toMatchObject({ code: 'EADDRINUSE' });
    expect(warn).toHaveBeenCalledOnce();
    const response = await exchange(
      PORT,
      'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
    );
    expect(response).toMatch(/^HTTP\/1\.1 200 /);
    expect(response.endsWith('\r\n\r\nmain')).toBe(true);
  } finally {
    main.close();
    occupied.close();
  }
});

it('releases the configured port on close', async () => {
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  await once(probe, 'close');
  const config = { PORT: 3000, HTTP_REDIRECT_PORT: String(port) };
  const logger = pino({ level: 'silent' });
  const redirect = startHttpRedirect({ config, logger });
  if (!redirect) throw new Error('expected an active listener');
  await once(redirect, 'listening');
  try {
    const response = await exchange(
      port,
      'GET / HTTP/1.1\r\nHost: app.meetpr.cn\r\nConnection: close\r\n\r\n',
    );
    expect(response).toMatch(/^HTTP\/1\.1 301 /);
  } finally {
    const closed = once(redirect, 'close');
    stopHttpRedirect(redirect, logger);
    await closed;
  }
  try {
    expect(await listen(probe, port)).toBe(port);
  } finally {
    probe.close();
  }
});

// Send the exact request target, including bytes a URL client would normalize or reject.
function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let response = '';
    socket.setTimeout(2000, () => socket.destroy(new Error('response timed out')));
    socket.on('error', reject);
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('latin1');
    });
    socket.on('end', () => {
      resolve(response);
    });
    socket.write(request);
  });
}

describe('HTTP redirect over TCP', () => {
  const server = createHttpRedirectServer();
  let port: number;
  beforeAll(async () => {
    port = await listen(server);
  });
  afterAll(() => {
    server.close();
  });

  it.each(['/referral?x=1&x=2+3', '/r/AB23CD', '/i/ABCDEFGHJK'])(
    'preserves %s on the fixed HTTPS origin',
    async (path) => {
      const response = await exchange(
        port,
        `GET ${path} HTTP/1.1\r\nHost: APP.MeetPR.CN.:80\r\nX-Forwarded-Proto: https\r\nConnection: close\r\n\r\n`,
      );
      expect(response).toMatch(/^HTTP\/1\.1 301 /);
      expect(response).toContain(`\r\nLocation: https://app.meetpr.cn${path}\r\n`);
      expect(response).toContain('\r\nCache-Control: public, max-age=3600\r\n');
    },
  );

  it.each([
    ['//evil.example/x', '/evil.example/x'],
    ['/\\evil.example', '/evil.example'],
    ['//\\/\\evil.example/x?to=//a', '/evil.example/x?to=//a'],
    ['http://evil.example/x', '/'],
    ['*', '/'],
    ['/a%0d%0aX-Test:%20yes?x=%2F', '/a%0d%0aX-Test:%20yes?x=%2F'],
  ])('keeps the raw target %s on the fixed origin', async (target, path) => {
    const response = await exchange(
      port,
      `GET ${target} HTTP/1.1\r\nHost: app.meetpr.cn\r\nConnection: close\r\n\r\n`,
    );
    expect(response).toMatch(/^HTTP\/1\.1 301 /);
    expect(response).toContain(`\r\nLocation: https://app.meetpr.cn${path}\r\n`);
  });

  it.each(['/bad\u0001target', '/中文'])('rejects %j or redirects to the root', async (target) => {
    const response = await exchange(
      port,
      `GET ${target} HTTP/1.1\r\nHost: app.meetpr.cn\r\nConnection: close\r\n\r\n`,
    );
    if (response.startsWith('HTTP/1.1 400 ')) {
      expect(response).not.toMatch(/location:/i);
    } else {
      expect(response).toMatch(/^HTTP\/1\.1 301 /);
      expect(response).toContain('\r\nLocation: https://app.meetpr.cn/\r\n');
    }
  });

  it('answers HEAD without a body', async () => {
    const response = await exchange(
      port,
      'HEAD /r/AB23CD HTTP/1.1\r\nHost: app.meetpr.cn\r\nConnection: close\r\n\r\n',
    );
    expect(response).toMatch(/^HTTP\/1\.1 301 /);
    expect(response).toContain('\r\nLocation: https://app.meetpr.cn/r/AB23CD\r\n');
    expect(response.endsWith('\r\n\r\n')).toBe(true);
  });

  it('closes a pipelined CONNECT without disrupting the previous response', async () => {
    const response = await exchange(
      port,
      'GET / HTTP/1.1\r\nHost: app.meetpr.cn\r\n\r\n' +
        'CONNECT example.org:443 HTTP/1.1\r\nHost: app.meetpr.cn\r\n\r\n',
    );
    expect(response).toMatch(/^HTTP\/1\.1 301 /);
    expect(response).toContain('\r\nHTTP/1.1 405 ');
    expect(response).toContain('\r\nConnection: close\r\n');
  });

  it.each([
    ['POST /', 'Content-Length: 4\r\n\r\ndata'],
    ['POST /', 'Expect: 100-continue\r\nContent-Length: 999\r\n\r\n'],
    ['PUT /', 'Content-Length: 999\r\n\r\n'],
    ['OPTIONS *', '\r\n'],
    ['CONNECT example.org:443', '\r\n'],
  ])('rejects %s without waiting for the body or sending 100', async (line, tail) => {
    const response = await exchange(port, line + ' HTTP/1.1\r\nHost: app.meetpr.cn\r\n' + tail);
    expect(response).toMatch(/^HTTP\/1\.1 405 /);
    expect(response).toContain('\r\nAllow: GET, HEAD\r\n');
    expect(response).toContain('\r\nConnection: close\r\n');
    expect(response).not.toMatch(/location:|100 Continue/i);
  });

  it.each([
    ['GET /health', 'Host: 10.0.0.2:3080\r\n'],
    ['GET /', ''],
    ['GET /', 'Host: app.meetpr.cn.evil\r\n'],
    ['GET /', 'Host: app.meetpr.cn:80@evil.example\r\n'],
    ['POST /', 'Host: other.example\r\nExpect: 100-continue\r\nContent-Length: 999\r\n'],
    ['POST /', 'Content-Length: 999\r\n'],
    ['CONNECT example.org:443', 'Host: other.example\r\n'],
  ])('returns only ok for %s with unmatched or missing Host (%j)', async (line, headers) => {
    const connection = line.startsWith('GET') ? 'Connection: close\r\n' : '';
    const response = await exchange(port, line + ' HTTP/1.1\r\n' + headers + connection + '\r\n');
    expect(response).toMatch(/^HTTP\/1\.1 200 /);
    expect(response).toContain('\r\nContent-Type: text/plain\r\n');
    expect(response).toContain('\r\nConnection: close\r\n');
    expect(response).not.toMatch(/location:|server:|x-powered-by:|100 Continue/i);
    expect(response.endsWith('\r\n\r\nok')).toBe(true);
  });
});
