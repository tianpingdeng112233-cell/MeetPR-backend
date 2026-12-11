import { createServer, type IncomingMessage, type Server } from 'node:http';
import { once } from 'node:events';
import { duplexPair, PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';

import jwt from 'jsonwebtoken';
import pino from 'pino';
import WebSocket, { type RawData, type WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { config, ids, makeContext, signToken } from '../../tests/helpers/studentActions';
import { createSuspensionCheck } from '../services/account-suspension';
import { createRealtimeHub } from './hub';
import { attachRealtimeUpgrade, REALTIME_HEARTBEAT_INTERVAL_MS } from './upgrade';

const logger = pino({ level: 'silent' });

function frameText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString();
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString();
  return Buffer.concat(data).toString();
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server, wss: WebSocketServer): Promise<void> {
  wss.close();
  for (const socket of wss.clients) socket.terminate();
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

async function expectUnauthorized(url: string, authorization?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(
      url,
      authorization === undefined ? {} : { headers: { Authorization: authorization } },
    );
    let rejected = false;

    socket.once('open', () => {
      reject(new Error('unexpected websocket upgrade'));
    });
    socket.once('unexpected-response', (_request, response: IncomingMessage) => {
      rejected = true;
      expect(response.statusCode).toBe(401);
      response.resume();
      response.once('close', () => {
        expect(response.complete).toBe(true);
        resolve();
      });
    });
    socket.once('error', (error) => {
      if (!rejected) reject(error);
    });
  });
}

async function expectDestroyedWithoutResponse(url: string, authorization: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { Authorization: authorization } });
    socket.once('open', () => {
      reject(new Error('unexpected websocket upgrade'));
    });
    socket.once('unexpected-response', () => {
      reject(new Error('unexpected HTTP response'));
    });
    socket.once('error', () => {
      resolve();
    });
  });
}

async function connect(url: string, authorization: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { Authorization: authorization } });
    socket.once('error', reject);
    socket.once('message', (data) => {
      expect(JSON.parse(frameText(data))).toEqual({ type: 'hello', payload: {} });
      resolve(socket);
    });
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('realtime websocket upgrade', () => {
  it('rejects missing, bad, and refresh bearer tokens with 401 before upgrading', async () => {
    const server = createServer();
    const hub = createRealtimeHub({ logger });
    const wss = attachRealtimeUpgrade({
      isSuspended: () => Promise.resolve(false),
      server,
      hub,
      config,
      logger,
    });
    const port = await listen(server);
    const url = `ws://127.0.0.1:${String(port)}/realtime`;
    const refreshToken = jwt.sign(
      { sub: ids.trainee, role: 'coached_student', typ: 'refresh' },
      config.JWT_REFRESH_SECRET,
      {
        algorithm: 'HS256',
        expiresIn: '30d',
        issuer: 'meetpr-api',
        audience: 'meetpr-client',
      },
    );

    try {
      await expectUnauthorized(url);
      await expectUnauthorized(url, 'Bearer not-a-jwt');
      await expectUnauthorized(url, `Bearer ${refreshToken}`);
    } finally {
      await closeServer(server, wss);
    }
  });

  it('rejects an issued suspended token before completing a realtime handshake', async () => {
    const server = createServer();
    const hub = createRealtimeHub({ logger });
    const wss = attachRealtimeUpgrade({
      server,
      hub,
      config,
      logger,
      isSuspended: (id) => Promise.resolve(id === ids.coach),
    });
    const socket = new PassThrough();
    const data: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => data.push(chunk));
    const closed = new Promise<void>((resolve) => socket.once('close', resolve));
    server.emit(
      'upgrade',
      { url: '/realtime', headers: { authorization: 'Bearer ' + signToken(ids.coach, 'coach') } },
      socket,
      Buffer.alloc(0),
    );
    try {
      await closed;
      const response = Buffer.concat(data).toString();
      expect(response).toMatch(/^HTTP\/1\.1 401/);
      expect(response).toContain('{"error":"ACCOUNT_SUSPENDED"}');
      expect(hub.connectionCount(ids.coach)).toBe(0);
    } finally {
      wss.close();
    }
  });

  it('returns a retryable handshake error when no suspension snapshot is available', async () => {
    const ctx = await makeContext(undefined, {
      afterQuery: (query) => {
        if (query.includes('"suspended_at" is not null')) throw new Error('test database offline');
        return Promise.resolve();
      },
    });
    const server = createServer();
    const wss = attachRealtimeUpgrade({
      server,
      hub: createRealtimeHub({ logger }),
      config,
      logger,
      isSuspended: createSuspensionCheck(ctx.db),
    });
    const socket = new PassThrough();
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    const closed = new Promise<void>((resolve) => socket.once('close', resolve));
    try {
      server.emit(
        'upgrade',
        { url: '/realtime', headers: { authorization: 'Bearer ' + ctx.coachToken } },
        socket,
        Buffer.alloc(0),
      );
      await closed;
      expect(Buffer.concat(chunks).toString()).toMatch(/^HTTP\/1\.1 503/);
    } finally {
      wss.close();
    }
  });

  it('keeps a responsive socket through a failed refresh and disconnects within 60 seconds of suspension', async () => {
    let offline = false;
    const ctx = await makeContext(undefined, {
      afterQuery: (query) => {
        if (offline && query.includes('"suspended_at" is not null'))
          throw new Error('test database offline');
        return Promise.resolve();
      },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const check = createSuspensionCheck(ctx.db);
    const server = createServer();
    const hub = createRealtimeHub({ logger });
    let checked: Promise<boolean> | undefined;
    const wss = attachRealtimeUpgrade({
      server,
      hub,
      config,
      logger,
      isSuspended: (id) => (checked = check(id)),
    });
    const [socket, peer] = duplexPair();
    const handshake = once(peer, 'data');
    peer.resume();
    try {
      server.emit(
        'upgrade',
        {
          method: 'GET',
          url: '/realtime',
          headers: {
            authorization: 'Bearer ' + ctx.coachToken,
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': 'AQIDBAUGBwgJCgsMDQ4PEA==',
          },
        },
        socket,
        Buffer.alloc(0),
      );
      await handshake;
      const [ws] = [...wss.clients];
      if (!ws) throw new Error('expected an upgraded socket');
      const heartbeat = async (elapsed: number) => {
        const pong = once(ws, 'pong');
        // Masked zero-length client pong.
        peer.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0]));
        await pong;
        vi.advanceTimersByTime(elapsed);
        await checked;
      };
      offline = true;
      await heartbeat(30000);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      offline = false;
      vi.advanceTimersByTime(5001);
      await check(ids.trainee); // Another request refreshes just after the heartbeat.
      await ctx.db
        .updateTable('users')
        .set({ suspended_at: new Date() })
        .where('id', '=', ids.coach)
        .execute();
      const suspendedAt = Date.now();
      await heartbeat(24999);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      const closed = once(ws, 'close');
      await heartbeat(30000);
      await closed;
      expect(Date.now() - suspendedAt).toBeLessThanOrEqual(60000);
      expect(hub.connectionCount(ids.coach)).toBe(0);
    } finally {
      socket.destroy();
      peer.destroy();
      wss.close();
    }
  });

  it('accepts only the exact /realtime path and sends hello to a valid access token', async () => {
    const server = createServer();
    const hub = createRealtimeHub({ logger });
    const wss = attachRealtimeUpgrade({
      isSuspended: () => Promise.resolve(false),
      server,
      hub,
      config,
      logger,
    });
    const port = await listen(server);
    const baseUrl = `ws://127.0.0.1:${String(port)}`;
    const authorization = `Bearer ${jwt.sign(
      { sub: ids.trainee, role: 'coached_student', typ: 'access' },
      config.JWT_ACCESS_SECRET,
      {
        algorithm: 'HS256',
        expiresIn: '15m',
        issuer: 'meetpr-api',
        audience: 'meetpr-client',
      },
    )}`;
    let socket: WebSocket | undefined;

    try {
      await expectDestroyedWithoutResponse(`${baseUrl}/realtime?query=1`, authorization);
      socket = await connect(`${baseUrl}/realtime`, authorization);
      expect(hub.connectionCount(ids.trainee)).toBe(1);
    } finally {
      socket?.terminate();
      await closeServer(server, wss);
    }
  });

  it('terminates a zombie socket within two 30-second heartbeat cycles', () => {
    vi.useFakeTimers();
    const server = createServer();
    const hub = createRealtimeHub({ logger });
    const wss = attachRealtimeUpgrade({
      isSuspended: () => Promise.resolve(false),
      server,
      hub,
      config,
      logger,
    });
    const ping = vi.fn();
    const terminate = vi.fn();
    const zombie = { ping, terminate } as unknown as WebSocket;
    wss.clients.add(zombie);

    vi.advanceTimersByTime(REALTIME_HEARTBEAT_INTERVAL_MS);
    expect(ping).toHaveBeenCalledOnce();
    expect(terminate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(REALTIME_HEARTBEAT_INTERVAL_MS);
    expect(terminate).toHaveBeenCalledOnce();

    wss.clients.delete(zombie);
    wss.close();
  });
});
