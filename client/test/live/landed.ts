import { sha3_256 } from '@noble/hashes/sha3.js';
import { serializeTransaction, type TransactionSerializable, type Hex } from 'viem';

import { toHex } from '../../src/bytes.js';
import type { Chain } from '../../src/chain.js';
import { aptos } from '../../src/chains/aptos.js';
import { bitcoin } from '../../src/chains/bitcoin.js';
import { cosmos } from '../../src/chains/cosmos.js';
import { chainIds, evm } from '../../src/chains/evm.js';
import { near } from '../../src/chains/near.js';
import { solana } from '../../src/chains/solana.js';
import { starknet } from '../../src/chains/starknet.js';
import { stellar } from '../../src/chains/stellar.js';
import { sui } from '../../src/chains/sui.js';
import { ton } from '../../src/chains/ton.js';
import { tron } from '../../src/chains/tron.js';
import { xrpl } from '../../src/chains/xrpl.js';

/** A real transaction found on a public network: its hash, its signed bytes where the network gives them out, and when they expired. */
export type Landed = {
  hash: string;
  payload?: string;
  expires?: { height: string } | { time: number };
};

export type LiveChain = {
  chain: Chain<unknown>;
  /** Somebody's public address that surely holds the native coin, and one holding the token. */
  rich: string;
  token?: { address: string; holder: string };
  /** A well-formed hash that no transaction has. */
  nobody: string;
  find(): Promise<Landed>;
};

const json = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
};
const post = <T>(url: string, body: unknown) =>
  json<T>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const zeros = '0'.repeat(64);

const APTOS = 'https://api.mainnet.aptoslabs.com/v1';
const BITCOIN = 'https://mempool.space/api';
const COSMOS = 'https://cosmos-rest.publicnode.com';
const STELLAR = 'https://horizon.stellar.org';
const SUI = 'https://graphql.mainnet.sui.io/graphql';
const TON = 'https://toncenter.com/api/v3';
const TRON = 'https://api.trongrid.io';
const XRPL = 'https://xrplcluster.com';

const base = evm({
  id: chainIds.base,
  rpc: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
});
const sol = solana({ rpc: 'https://api.mainnet-beta.solana.com' });
const nearChain = near({ rpc: ['https://rpc.mainnet.near.org', 'https://near.drpc.org'] });
const stark = starknet({ rpc: 'https://starknet-rpc.publicnode.com' });

export const live: Record<string, LiveChain> = {
  base: {
    chain: base,
    rich: '0x4200000000000000000000000000000000000006',
    token: {
      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      holder: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
    },
    nobody: `0x${zeros}`,
    async find() {
      const tip = await base.height();
      const block = await base.link.request<{ transactions: Record<string, string>[] }>({
        method: 'eth_getBlockByNumber',
        params: [`0x${(tip - 5n).toString(16)}`, true],
      });
      const t = block.transactions.find(({ type }) => type === '0x2')!;
      const { r, s, yParity } = t as { r: Hex; s: Hex; yParity: Hex };
      const unsigned: TransactionSerializable = {
        type: 'eip1559',
        chainId: Number(t.chainId),
        nonce: Number(t.nonce),
        maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas!),
        maxFeePerGas: BigInt(t.maxFeePerGas!),
        gas: BigInt(t.gas!),
        to: t.to as Hex,
        value: BigInt(t.value!),
        data: t.input as Hex,
        accessList: t.accessList as unknown as [],
      };
      return {
        hash: t.hash!,
        payload: serializeTransaction(unsigned, { r, s, yParity: Number(yParity) }),
      };
    },
  },

  solana: {
    chain: sol,
    rich: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
    nobody: '1'.repeat(64),
    async find() {
      const slot = await sol.link.request<number>({
        method: 'getSlot',
        params: [{ commitment: 'finalized' }],
      });
      const block = await sol.link.request<{
        transactions: { transaction: [string]; meta: { err: unknown } }[];
      }>({
        method: 'getBlock',
        params: [
          slot - 20,
          {
            encoding: 'base64',
            transactionDetails: 'full',
            maxSupportedTransactionVersion: 1,
            rewards: false,
          },
        ],
      });
      const payload = block.transactions.filter(({ meta }) => !meta.err).at(-1)!.transaction[0];
      return { hash: sol.hashOf!(payload)!, payload };
    },
  },

  bitcoin: {
    chain: bitcoin({ api: [BITCOIN, 'https://blockstream.info/api'] }),
    rich: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo',
    nobody: zeros,
    async find() {
      const tip = await (await fetch(`${BITCOIN}/blocks/tip/hash`)).text();
      const ids = await json<string[]>(`${BITCOIN}/block/${tip}/txids`);
      const hash = ids[1]!;
      return { hash, payload: await (await fetch(`${BITCOIN}/tx/${hash}/hex`)).text() };
    },
  },

  tron: {
    chain: tron({ api: TRON }),
    rich: 'TNaRAoLUyYEV2uF7GUrzSjRQTU8v5ZJ5VR',
    token: {
      address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      holder: 'TNaRAoLUyYEV2uF7GUrzSjRQTU8v5ZJ5VR',
    },
    nobody: zeros,
    async find() {
      type Signed = {
        txID: string;
        ret: { contractRet: string }[];
        raw_data: { expiration: number; contract: { type: string }[] };
      };
      const { transactions } = await post<{ transactions: Signed[] }>(
        `${TRON}/wallet/getnowblock`,
        {},
      );
      const found = transactions.find(
        ({ ret, raw_data }) =>
          ret[0]?.contractRet === 'SUCCESS' && raw_data.contract[0]?.type === 'TransferContract',
      )!;
      return {
        hash: found.txID,
        payload: JSON.stringify(found),
        expires: { time: found.raw_data.expiration },
      };
    },
  },

  xrpl: {
    chain: xrpl({ rpc: XRPL }),
    rich: 'rrrrrrrrrrrrrrrrrrrn5RM1rHd',
    nobody: zeros,
    async find() {
      const call = <T>(method: string, params: object) =>
        post<{ result: T }>(XRPL, { method, params: [params] }).then(({ result }) => result);
      const { ledger } = await call<{ ledger: { transactions: string[] } }>('ledger', {
        ledger_index: 'validated',
        transactions: true,
      });
      for (const hash of ledger.transactions) {
        const found = await call<{
          meta: { TransactionResult: string };
          LastLedgerSequence?: number;
        }>('tx', { transaction: hash });
        if (found.meta.TransactionResult !== 'tesSUCCESS' || !found.LastLedgerSequence) continue;
        const { tx } = await call<{ tx: string }>('tx', { transaction: hash, binary: true });
        return { hash, payload: tx, expires: { height: String(found.LastLedgerSequence) } };
      }
      throw new Error('no plain transaction in this ledger');
    },
  },

  stellar: {
    chain: stellar({ horizon: STELLAR }),
    rich: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    token: {
      address: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
      holder: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    },
    nobody: zeros,
    async find() {
      type Row = {
        hash: string;
        envelope_xdr: string;
        preconditions?: { timebounds?: { max_time?: string } };
        fee_bump_transaction?: object;
      };
      const page = await json<{ _embedded: { records: Row[] } }>(
        `${STELLAR}/transactions?order=desc&limit=50&include_failed=false`,
      );
      const found = page._embedded.records.find(
        ({ preconditions }) => Number(preconditions?.timebounds?.max_time ?? 0) > 0,
      )!;
      return {
        hash: found.hash,
        payload: found.envelope_xdr,
        expires: { time: Number(found.preconditions!.timebounds!.max_time) * 1_000 },
      };
    },
  },

  sui: {
    chain: sui({ graphql: SUI }),
    rich: '0x0000000000000000000000000000000000000000000000000000000000000005',
    nobody: '1'.repeat(32),
    async find() {
      type Node = {
        digest: string;
        transactionBcs: string;
        signatures: { signatureBytes: string }[];
        effects: { status: string };
      };
      const { data } = await post<{ data: { transactions: { nodes: Node[] } } }>(SUI, {
        query:
          '{ transactions(last: 40) { nodes { digest transactionBcs signatures { signatureBytes } effects { status } } } }',
      });
      const found = data.transactions.nodes.find(
        ({ effects, transactionBcs }) =>
          effects.status === 'SUCCESS' && transactionBcs.length < 4_000,
      )!;
      const signatures = found.signatures.map(({ signatureBytes }) => signatureBytes);
      return {
        hash: found.digest,
        payload: JSON.stringify({ transaction: found.transactionBcs, signatures }),
      };
    },
  },

  aptos: {
    chain: aptos({ api: APTOS }),
    rich: '0x1',
    nobody: `0x${zeros}`,
    async find() {
      const rows = await json<{ type: string; hash: string; success: boolean }[]>(
        `${APTOS}/transactions?limit=100`,
      );
      for (const { hash } of rows.filter(
        ({ type, success }) => type === 'user_transaction' && success,
      )) {
        const response = await fetch(`${APTOS}/transactions/by_hash/${hash}`, {
          headers: { accept: 'application/x-bcs' },
        });
        const bytes = new Uint8Array(await response.arrayBuffer());
        // A tag, the version and the transaction's own tag come first. Where the signed part ends is found by its hash.
        const prefix = sha3_256(new TextEncoder().encode('APTOS::Transaction'));
        for (let end = 100; end < Math.min(bytes.length, 1_500); end++) {
          const signed = bytes.subarray(10, end);
          if (`0x${toHex(sha3_256(Uint8Array.from([...prefix, 0, ...signed])))}` === hash) {
            return { hash, payload: `0x${toHex(signed)}` };
          }
        }
      }
      throw new Error('no small transaction among the latest');
    },
  },

  near: {
    chain: nearChain,
    rich: 'near',
    token: { address: 'wrap.near', holder: 'intents.near' },
    nobody: `${'1'.repeat(32)}:near`,
    async find() {
      const { chunks } = await nearChain.link.request<{ chunks: { chunk_hash: string }[] }>({
        method: 'block',
        params: { finality: 'final' },
      });
      for (const { chunk_hash } of chunks) {
        const { transactions } = await nearChain.link.request<{
          transactions: { hash: string; signer_id: string }[];
        }>({
          method: 'chunk',
          params: { chunk_id: chunk_hash },
        });
        // Not given out in the form they were signed in, so only the hash is checked here.
        for (const { hash, signer_id } of transactions) {
          const tracked = `${hash}:${signer_id}`;
          const sighting = await nearChain.look({
            hash: tracked,
            payload: null,
            expires: null,
            note: null,
            wantFinal: false,
          });
          if (sighting.state === 'confirmed') return { hash: tracked };
        }
      }
      throw new Error('no transaction in the last block');
    },
  },

  cosmos: {
    chain: cosmos({ rest: COSMOS, denom: 'uatom' }),
    rich: 'cosmos1fl48vsnmsdzcv85q5d2q4z5ajdha8yu34mf0eh',
    nobody: zeros,
    async find() {
      const tip = Number(await live.cosmos!.chain.height());
      for (let height = tip - 1; height > tip - 60; height--) {
        const { block } = await json<{ block: { data: { txs: string[] } } }>(
          `${COSMOS}/cosmos/base/tendermint/v1beta1/blocks/${height}`,
        );
        for (const payload of block.data.txs) {
          const hash = live.cosmos!.chain.hashOf!(payload)!;
          const found = await json<{
            tx_response: { code: number };
            tx: { body: { timeout_height: string } };
          }>(`${COSMOS}/cosmos/tx/v1beta1/txs/${hash}`).catch(() => null);
          if (found?.tx_response.code !== 0) continue;
          const { timeout_height } = found.tx.body;
          return {
            hash,
            payload,
            ...(timeout_height === '0' ? {} : { expires: { height: timeout_height } }),
          };
        }
      }
      throw new Error('no transaction in the last blocks');
    },
  },

  ton: {
    chain: ton({ api: TON }),
    rich: 'Ef9VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVbxn',
    nobody: 'A'.repeat(43) + '=',
    async find() {
      type Row = {
        in_msg: { hash: string; source: string | null; created_lt: string | null } | null;
        description: { aborted?: boolean };
      };
      const { transactions } = await json<{ transactions: Row[] }>(
        `${TON}/transactions?limit=200&sort=desc&workchain=0`,
      );
      const found = transactions.find(
        ({ in_msg, description }) => in_msg && !in_msg.source && !description.aborted,
      )!;
      return { hash: found.in_msg!.hash };
    },
  },

  starknet: {
    chain: stark,
    rich: '0x01176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8',
    nobody: '0x1',
    async find() {
      const tip = Number(await stark.height());
      const { transactions } = await stark.link.request<{ transactions: string[] }>({
        method: 'starknet_getBlockWithTxHashes',
        params: [{ block_number: tip - 10 }],
      });
      for (const hash of transactions) {
        const sighting = await stark.look({
          hash,
          payload: null,
          expires: null,
          note: null,
          wantFinal: false,
        });
        if (sighting.state === 'confirmed') return { hash };
      }
      throw new Error('no transaction in that block');
    },
  },
};
