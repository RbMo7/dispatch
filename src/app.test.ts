import { describe, expect, it } from 'vitest';

import { buildApp } from './app.js';
import { ChainRegistry } from './chain-registry/chain-registry.js';
import { InMemoryDispatchStore } from './repository/in-memory-dispatch-store.js';
import { registryFromConfig } from './asset-registry/configured-assets.js';

async function testApp(pingDatabase?: () => Promise<unknown>) {
  return buildApp({
    store: new InMemoryDispatchStore(),
    chainRegistry: await ChainRegistry.load([], {}),
    authToken: 'test-token',
    defaultRetryPolicy: false,
    assets: registryFromConfig(),
    readToken: {},
    listSenders: () => Promise.resolve([]),
    readSetup: () => Promise.reject(new Error('not read in this test')),
    ...(pingDatabase ? { pingDatabase } : {}),
  });
}

describe('GET /health', () => {
  it('returns ok, without requiring auth', async () => {
    const app = await testApp();

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('GET /ready', () => {
  it('returns ready while the database answers, without requiring auth', async () => {
    const app = await testApp(() => Promise.resolve([]));

    const response = await app.inject({ method: 'GET', url: '/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
  });

  it.each([
    ['refuses', () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:5432'))],
    ['never answers', () => new Promise(() => {})],
  ])('returns 503 when the database %s, and never says where it is', async (_, ping) => {
    const app = await testApp(ping);

    const response = await app.inject({ method: 'GET', url: '/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'the database does not answer' });
  });
});
