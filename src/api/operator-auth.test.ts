import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';

import { parseApiTokens, tokenKindOf } from './operator-auth.js';

describe('parseApiTokens', () => {
  it.each([
    ['missing', '', /AUTH_TOKEN is not set/],
    ['blank', '  ', /AUTH_TOKEN is not set/],
    ['the published example', 'dev-secret', /published in this repository/],
  ])('refuses to start with an AUTH_TOKEN that is %s', (_, token, message) => {
    expect(() => parseApiTokens(token, undefined)).toThrow(message);
  });

  it('refuses an operator token that is empty or the same', () => {
    expect(() => parseApiTokens('secret', '')).toThrow(/OPERATOR_TOKEN is set but empty/);
    expect(() => parseApiTokens('secret', 'secret')).toThrow(/must differ/);
  });
});

describe('tokenKindOf', () => {
  const tokens = parseApiTokens('auth-token', 'operator-token');
  const kindOf = (authorization?: string) =>
    tokenKindOf({ headers: { authorization } } as FastifyRequest, tokens);

  it('knows each token, and nothing else', () => {
    expect(kindOf('Bearer auth-token')).toBe('auth');
    expect(kindOf('Bearer operator-token')).toBe('operator');
    for (const wrong of [undefined, '', 'Bearer', 'Bearer ', 'auth-token', 'bearer auth-token']) {
      expect(kindOf(wrong)).toBeNull();
    }
    expect(kindOf('Bearer auth-toke')).toBeNull();
    expect(kindOf('Bearer auth-token2')).toBeNull();
  });
});
