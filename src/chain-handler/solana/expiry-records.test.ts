import { Keypair, SystemProgram, Transaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import { SolanaChainHandler } from './solana-chain-handler.js';

const DAY_OF_BLOCKS = 216_000;

/** A chain that never sees any transaction, at a block height the test moves. */
function setup() {
  const payer = Keypair.generate();
  const chain = { height: 1_000_000 };
  const handler = new SolanaChainHandler({
    connection: {
      getBlockHeight: () => Promise.resolve(chain.height),
      getSignatureStatuses: () => Promise.resolve({ value: [null] }),
    } as unknown as Connection,
    senderAddress: payer.publicKey.toBase58(),
  });
  /** Hands the handler a transaction it has not seen, and returns its hash. */
  const restore = async () => {
    const tx = new Transaction({
      feePayer: payer.publicKey,
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 0,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: payer.publicKey,
        lamports: 1,
      }),
    );
    tx.sign(payer);
    await handler.restoreInFlight([tx.serialize().toString('base64')]);
    return bs58.encode(tx.signature!);
  };
  return { chain, handler, restore };
}

describe('SolanaChainHandler expiry records', () => {
  it('forgets a transaction two days of blocks behind the newest, and nothing sooner', async () => {
    const { chain, handler, restore } = setup();
    const ancient = await restore();
    chain.height += 1.5 * DAY_OF_BLOCKS;
    const yesterday = await restore();
    expect(await handler.getStatus(ancient)).toEqual({ ok: true, value: 'EXPIRED' });

    chain.height += DAY_OF_BLOCKS;
    await restore();

    // With no record, expiry can't be proven, so the Coordinator's own timeout decides.
    expect(await handler.getStatus(ancient)).toEqual({ ok: true, value: 'PENDING' });
    expect(await handler.getStatus(yesterday)).toEqual({ ok: true, value: 'EXPIRED' });
  });
});
