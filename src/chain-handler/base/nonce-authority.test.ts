import { describe, expect, it } from 'vitest';

import { NonceCounter } from './nonce-authority.js';

describe('NonceCounter', () => {
  it('assigns sequential, non-colliding values starting from the given initial nonce', () => {
    const counter = new NonceCounter(5);

    expect(counter.assignNext()).toBe(5);
    expect(counter.assignNext()).toBe(6);
    expect(counter.assignNext()).toBe(7);
  });

  it('peek reflects the next value assignNext would hand out, without assigning it', () => {
    const counter = new NonceCounter(0);

    expect(counter.peek()).toBe(0);
    expect(counter.peek()).toBe(0); // reading twice doesn't advance it
    counter.assignNext();
    expect(counter.peek()).toBe(1);
  });

  it('resyncTo corrects the counter to a fresh on-chain value, discarding any drift', () => {
    const counter = new NonceCounter(0);
    counter.assignNext();
    counter.assignNext();
    expect(counter.peek()).toBe(2);

    counter.resyncTo(0); // e.g. those two assignments never actually broadcast
    expect(counter.peek()).toBe(0);
    expect(counter.assignNext()).toBe(0);
  });

  it('advanceTo only ever moves forward — never back onto nonces already handed out (review of #13)', () => {
    const counter = new NonceCounter(10);
    counter.assignNext(); // 10 in flight
    counter.assignNext(); // 11 in flight

    counter.advanceTo(8); // chain's confirmed count lags what's in flight
    expect(counter.peek()).toBe(12);

    counter.advanceTo(15); // chain is genuinely ahead
    expect(counter.peek()).toBe(15);
  });

  it('release hands back the most recently assigned nonce as if it was never assigned (#24)', () => {
    const counter = new NonceCounter(5);
    counter.assignNext(); // 5
    counter.assignNext(); // 6

    expect(counter.release(6)).toBe(true);
    expect(counter.peek()).toBe(6);
    expect(counter.isGap(6)).toBe(false);
    expect(counter.assignNext()).toBe(6);
  });

  it('release of an earlier nonce is a gap, which the next assignments fill lowest first', () => {
    const counter = new NonceCounter(5);
    for (let i = 0; i < 4; i++) counter.assignNext(); // 5 to 8

    expect(counter.release(7)).toBe(true);
    expect(counter.release(5)).toBe(true);
    expect(counter.isGap(5)).toBe(true);
    expect(counter.peek()).toBe(9);

    expect([counter.assignNext(), counter.assignNext(), counter.assignNext()]).toEqual([5, 7, 9]);
  });

  it('releasing every nonce down from the top leaves no gap', () => {
    const counter = new NonceCounter(5);
    for (let i = 0; i < 3; i++) counter.assignNext(); // 5 to 7

    counter.release(5);
    counter.release(6);
    counter.release(7);

    expect(counter.peek()).toBe(5);
    expect(counter.isGap(5)).toBe(false);
    expect(counter.assignNext()).toBe(5);
    expect(counter.assignNext()).toBe(6);
  });

  it('never takes back a nonce it did not assign', () => {
    const counter = new NonceCounter(5);
    expect(counter.release(5)).toBe(false);
    expect(counter.assignNext()).toBe(5);
  });

  it('forgets a gap the chain has moved past', () => {
    const counter = new NonceCounter(5);
    for (let i = 0; i < 4; i++) counter.assignNext(); // 5 to 8
    counter.release(5);
    counter.release(7);

    counter.advanceTo(6); // something used 5

    expect(counter.assignNext()).toBe(7);
    expect(counter.assignNext()).toBe(9);
  });
});
