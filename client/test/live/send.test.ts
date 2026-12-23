import { existsSync, readFileSync } from 'node:fs';

import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { createPublicClient, createWalletClient, custom, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { describe, expect, it } from 'vitest';

import { chainIds, evm } from '../../src/chains/evm.js';
import { solana } from '../../src/chains/solana.js';
import { createClient } from '../../src/client.js';

/**
 * Real sends on the test networks, from the repo's own dev wallets: nothing to
 * itself on Base Sepolia, and one lamport to itself on Solana devnet.
 */
const repo = new URL('../../../', import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, repo), 'utf8')) as unknown;
const solanaWallet = '.devnet-fixtures/sender-keypair.json';

describe('Base Sepolia', () => {
  const keys = read('signer/keys.dev.json') as { secp256k1: Record<string, string> };
  const account = privateKeyToAccount(`0x${keys.secp256k1['dev-sender']!.replace(/^0x/, '')}`);

  it('sends with viem signing and this client carrying it', { timeout: 60_000 }, async () => {
    const client = createClient({
      chains: {
        base: evm({
          id: chainIds.baseSepolia,
          rpc: ['https://sepolia.base.org', 'https://base-sepolia-rpc.publicnode.com'],
        }),
      },
    });
    // viem reads and signs through the same batched link.
    const wallet = createWalletClient({
      account,
      chain: baseSepolia,
      transport: custom({ request: client.base.request }),
    });
    const id = `live-${Date.now()}`;
    // The dev wallet holds dust, and viem's default allows for a fee that doubles.
    const { baseFeePerGas } = await createPublicClient({
      chain: baseSepolia,
      transport: custom({ request: client.base.request }),
    }).getBlock();
    const fees = {
      gas: 21_000n,
      maxPriorityFeePerGas: 1n,
      maxFeePerGas: (baseFeePerGas! * 11n) / 10n,
    };
    const sign = async (): Promise<Hex> =>
      wallet.signTransaction(
        await wallet.prepareTransactionRequest({ to: account.address, value: 0n, ...fees }),
      );
    const sent = client.base.send({ id, sign });
    expect(client.base.send({ id, sign })).toBe(sent);
    const landed = await sent.wait();
    expect(landed).toMatchObject({ status: 'confirmed', error: null });

    // Somebody else's client agrees.
    const outside = createPublicClient({
      chain: baseSepolia,
      transport: http('https://sepolia.base.org'),
    });
    const receipt = await outside.getTransactionReceipt({ hash: landed.hash as Hex });
    expect(String(receipt.blockNumber)).toBe(landed.height);
    console.log('base sepolia', landed.hash, `${landed.updatedAt - landed.createdAt} ms`);
    client.close();
  });
});

describe.runIf(existsSync(new URL(solanaWallet, repo)))('Solana devnet', () => {
  const payer = Keypair.fromSecretKey(Uint8Array.from(read(solanaWallet) as number[]));
  const rpc = process.env.SOLANA_DEVNET_RPC_URL ?? 'https://api.devnet.solana.com';
  const transfer = (blockhash: string, lastValidBlockHeight: number) => {
    const transaction = new Transaction({
      feePayer: payer.publicKey,
      blockhash,
      lastValidBlockHeight,
    }).add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: payer.publicKey,
        lamports: 1,
      }),
    );
    transaction.sign(payer);
    return transaction.serialize();
  };

  it('sends with web3.js signing and this client carrying it', { timeout: 60_000 }, async () => {
    const client = createClient({ chains: { solana: solana({ rpc }) } });
    const sent = client.solana.send({
      sign: async ({ lifetime }) => {
        const { blockhash, lastValidBlockHeight } = await lifetime();
        return transfer(blockhash, lastValidBlockHeight);
      },
    });
    const landed = await sent.wait();
    expect(landed).toMatchObject({ status: 'confirmed', error: null });
    console.log('solana devnet', landed.hash, `${landed.updatedAt - landed.createdAt} ms`);
    client.close();
  });

  it(
    'proves a send that vanished dead, signs it again, and lands it once',
    { timeout: 420_000 },
    async () => {
      // The first signature is swallowed: the node says "sent" and passes nothing on.
      let swallowed: string | null = null;
      const lossy: typeof fetch = async (input, init) => {
        const body = JSON.parse(init?.body as string) as {
          id: number;
          method: string;
          params: string[];
        };
        if (body.method === 'sendTransaction') {
          swallowed ??= body.params[0]!;
          if (body.params[0] === swallowed)
            return Response.json({ jsonrpc: '2.0', id: body.id, result: 'sent' });
        }
        return fetch(input, init);
      };
      const chain = solana({ rpc, fetch: lossy });
      const client = createClient({ chains: { solana: chain } });
      const signed: string[] = [];
      const sent = client.solana.send({
        renew: 1,
        sign: async ({ lifetime }) => {
          const { blockhash, lastValidBlockHeight } = await lifetime();
          const bytes = transfer(blockhash, lastValidBlockHeight);
          signed.push(chain.hashOf!(chain.payloadOf!(bytes))!);
          return bytes;
        },
      });
      const landed = await sent.wait();
      expect(signed).toHaveLength(2);
      expect(landed).toMatchObject({ status: 'confirmed', hash: signed[1] });
      const outside = solana({ rpc });
      expect(
        await outside.look({
          hash: signed[0]!,
          payload: null,
          expires: null,
          note: null,
          wantFinal: false,
        }),
      ).toEqual({ state: 'missing' });
      console.log(
        'solana devnet, second signature',
        landed.hash,
        `${Math.round((landed.updatedAt - landed.createdAt) / 1_000)} s`,
      );
      client.close();
    },
  );
});
