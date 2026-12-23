import type { Chain, Sighting, TransactionRef } from '../../src/chain.js';
import { Link } from '../../src/link.js';

/** A chain the test drives by hand: what `broadcast` does and what `look` sees are both set from outside. */
export class FakeChain implements Chain<{ blockhash: string }> {
  family = 'fake';
  pollMs = 5;
  resendMs = 20;
  abandonMs = 60_000;
  link = new Link('http://unused.invalid');
  sent: { payload: string; attempt: number }[] = [];
  looks: TransactionRef[] = [];
  onBroadcast: (payload: string, attempt: number) => Promise<{ hash?: string }> = () =>
    Promise.resolve({});
  sees: (ref: TransactionRef) => Sighting | Promise<Sighting> = () => ({ state: 'missing' });

  payloadOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  hashOf = (payload: string): string | undefined => `hash-of-${payload}`;
  lifetime = () => Promise.resolve({ blockhash: 'recent' });
  broadcast = (payload: string, { attempt }: { attempt: number }) => {
    this.sent.push({ payload, attempt });
    return this.onBroadcast(payload, attempt);
  };
  look = (ref: TransactionRef) => {
    this.looks.push(ref);
    return Promise.resolve(this.sees(ref));
  };
  height = () => Promise.resolve(1n);
  balance = () => Promise.resolve(0n);
}

export const confirmed: Sighting = { state: 'confirmed', height: 7, final: false };

export function until(check: () => boolean, what = 'the condition'): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const poll = () => {
      if (check()) return resolve();
      if (Date.now() - startedAt > 3_000) return reject(new Error(`${what} never came`));
      setTimeout(poll, 2);
    };
    poll();
  });
}
