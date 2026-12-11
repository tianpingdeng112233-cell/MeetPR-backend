import { Agent, createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import type { Express } from 'express';
import supertest from 'supertest';
import { onTestFinished } from 'vitest';

export function supertestApp(app: Express) {
  const server = createServer(app);
  // Exercise Supertest and Node's HTTP parser without binding a listening port.
  const agent = new Agent();
  agent.createConnection = () => {
    const [client, peer] = duplexPair();
    Object.assign(client, { setNoDelay: () => client });
    Object.assign(peer, { remoteAddress: '127.0.0.1' });
    server.emit('connection', peer);
    return client;
  };
  const api = supertest.agent('http://localhost').use((req: supertest.Test) => {
    req.agent(agent);
  });
  onTestFinished(() => {
    agent.destroy();
  });
  return api;
}
