import { readFileSync } from 'node:fs';

import { sha256 } from '@noble/hashes/sha2.js';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction as SolanaTransaction,
} from '@solana/web3.js';
import { keccak256, parseEther, serializeTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import { fromBase58, toBase58, toBase64 } from '../src/bytes.js';
import type { Chain } from '../src/chain.js';
import { aptos } from '../src/chains/aptos.js';
import { bitcoin } from '../src/chains/bitcoin.js';
import { cosmos } from '../src/chains/cosmos.js';
import { evm } from '../src/chains/evm.js';
import { near } from '../src/chains/near.js';
import { solana } from '../src/chains/solana.js';
import { stellar } from '../src/chains/stellar.js';
import { sui } from '../src/chains/sui.js';
import { tron } from '../src/chains/tron.js';
import { xrpl } from '../src/chains/xrpl.js';
import { fakeNode } from './support/fake-node.js';

/**
 * Real transactions from the public networks, recorded by `test/live` with
 * `RECORD=1`. The hash worked out here has to be the one the network gave it,
 * since that is what every later look asks for.
 */
type Landed = { hash: string; payload: string; expires?: object };
const recorded = <T>(name: string) =>
  JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8')) as T;

const nowhere = 'http://unused.invalid';
const chains: Record<string, Chain<never>> = {
  base: evm({ id: 8453, rpc: nowhere }),
  bitcoin: bitcoin({ api: nowhere }),
  tron: tron({ api: nowhere }),
  xrpl: xrpl({ rpc: nowhere }),
  stellar: stellar({ horizon: nowhere }),
  sui: sui({ graphql: nowhere }),
  aptos: aptos({ api: nowhere }),
  cosmos: cosmos({ rest: nowhere, denom: 'uatom' }),
};

describe('real transactions', () => {
  it.each(Object.entries(chains))(
    '%s: the hash and the expiry come out of the bytes',
    (name, chain) => {
      const { hash, payload, expires } = recorded<Landed>(name);
      expect(chain.hashOf!(payload)).toBe(hash);
      expect(chain.expiryOf?.(payload)).toEqual(expires);
    },
  );

  type Sample = Landed & { blockhash: string; durable: boolean };
  it.each(Object.entries(recorded<Record<string, Sample>>('solana')))(
    'solana %s: the signature and the end of its blockhash come out of the bytes',
    async (_kind, { hash, payload, blockhash, durable }) => {
      const node = fakeNode({ rpc: () => ({ value: { blockhash, lastValidBlockHeight: 500 } }) });
      const chain = solana({ rpc: nowhere, fetch: node.fetch });
      expect(chain.hashOf!(payload)).toBe(hash);
      expect(chain.expiryOf!(payload)).toBeUndefined();
      await chain.lifetime!();
      // One built on a durable nonce outlives any blockhash.
      expect(chain.expiryOf!(payload)).toEqual(durable ? undefined : { height: '500' });
    },
  );
});

describe('transactions made here', () => {
  it('agrees with viem on every type, with a blob transaction still carrying its blobs', async () => {
    const chain = chains.base!;
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const common = {
      chainId: 8453,
      nonce: 3,
      gas: 21_000n,
      to: account.address,
      value: parseEther('1'),
    } as const;
    const fees = { maxFeePerGas: 5n, maxPriorityFeePerGas: 1n };
    const signed: Hex[] = await Promise.all([
      account.signTransaction({ ...common, type: 'legacy', gasPrice: 5n }),
      account.signTransaction({ ...common, type: 'eip2930', gasPrice: 5n, accessList: [] }),
      account.signTransaction({ ...common, ...fees, type: 'eip1559' }),
    ]);
    for (const payload of signed) expect(chain.hashOf!(payload)).toBe(keccak256(payload));

    const blob = {
      ...common,
      ...fees,
      type: 'eip4844',
      maxFeePerBlobGas: 5n,
      blobVersionedHashes: [`0x01${'22'.repeat(31)}`],
    } as const;
    const signature = { r: `0x${'33'.repeat(32)}`, s: `0x${'44'.repeat(32)}`, yParity: 1 } as const;
    const bare = serializeTransaction(blob, signature);
    const sidecar = {
      blob: `0x${'55'.repeat(131_072)}`,
      commitment: `0x${'66'.repeat(48)}`,
      proof: `0x${'77'.repeat(48)}`,
    } as const;
    const wrapped = serializeTransaction({ ...blob, sidecars: [sidecar] }, signature);
    expect(wrapped.length).toBeGreaterThan(bare.length + 200_000);
    expect(chain.hashOf!(bare)).toBe(keccak256(bare));
    expect(chain.hashOf!(wrapped)).toBe(keccak256(bare));
    // zkSync hashes its own type in parts, so only the node can say.
    expect(chain.hashOf!('0x71c0')).toBeUndefined();
  });

  it('agrees with web3.js, and turns down one the fee payer has not signed', () => {
    const chain = solana({ rpc: nowhere });
    const payer = Keypair.generate();
    const transaction = new SolanaTransaction({
      feePayer: payer.publicKey,
      blockhash: PublicKey.unique().toBase58(),
      lastValidBlockHeight: 1,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: PublicKey.unique(),
        lamports: 1,
      }),
    );
    const unsigned = transaction.serialize({ requireAllSignatures: false });
    expect(() => chain.hashOf!(unsigned.toString('base64'))).toThrow('has not signed');
    transaction.sign(payer);
    const payload = chain.payloadOf!(transaction.serialize());
    expect(fromBase58(chain.hashOf!(payload)!)).toEqual(Uint8Array.from(transaction.signature!));
  });

  it('cuts a NEAR signature off by the kind of key, whatever its bytes', () => {
    const chain = near({ rpc: nowhere });
    const sender = new TextEncoder().encode('alice.near');
    for (const [keyType, keyBytes, signatureBytes] of [
      [0, 32, 64],
      [1, 64, 65],
    ] as const) {
      const unsigned = Uint8Array.from([
        sender.length,
        0,
        0,
        0,
        ...sender,
        keyType,
        ...Array<number>(keyBytes).fill(7),
        1,
        2,
        3,
      ]);
      // The signature's first byte is 0, which is also how an ed25519 one would start.
      const signed = Uint8Array.from([
        ...unsigned,
        keyType,
        ...Array<number>(signatureBytes).fill(0),
      ]);
      expect(chain.hashOf!(toBase64(signed))).toBe(toBase58(sha256(unsigned)));
    }
    expect(() => chain.hashOf!(toBase64(Uint8Array.from([1, 0, 0, 0, 97, 0, 1, 2])))).toThrow();
  });
});
