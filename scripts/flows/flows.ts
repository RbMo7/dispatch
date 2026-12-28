/**
 * One entry per row of the flow-coverage table (`.scratch/flow-coverage/spec.md`)
 * that today's engine can run. Each flow submits its Dispatches, drives them
 * to an end state, and returns them for the runner to photograph.
 */
import {
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { createPublicClient, encodeFunctionData, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { castVote } from '../../src/chain-handler/solana/test-support/squads-e2e-fixtures.js';
import {
  type Assets,
  BASE_CHAIN_ID,
  BASE_RPC_URL,
  SIGNED_ALLOWANCE,
  SOLANA_RPC_URL,
} from './config.js';
import { FLOW_VAULT_ABI } from './contracts.js';
import { type DispatchView, type EngineApi, SETTLED } from './engine-api.js';
import { confirmSafeTx, type Multisigs, safeKeys, squadsKeys } from './multisig.js';
import { EXTRA_TOKEN } from './prepare.js';
import {
  baseAttacks,
  baseReplay,
  type ListedPayment,
  NETWORK,
  replayUntilSettled,
  runAttacks,
  type SignerTarget,
  signPayments,
  solanaAttacks,
  solanaReplay,
  type Theft,
} from './signed-payments.js';

export type Wallets = {
  solana: { payouts: string; refunds: string; signed: string; relay: Keypair };
  base: {
    payouts: `0x${string}`;
    refunds: `0x${string}`;
    signed: `0x${string}`;
    relayKey: `0x${string}`;
  };
};

export type FlowContext = {
  api: EngineApi;
  assets: Assets;
  /** Row 3's token, deployed by the run and unknown to the engine until the row adds it. */
  extraToken: `0x${string}` | null;
  /** The Squads multisig and the Safe rows 11 and 12 send from, when the run made them. */
  multisigs: Multisigs | null;
  wallets: Wallets;
  /** The RPC proxy's control URL, when the engine's RPCs go through it; rows 9 and 10 need it. */
  proxyUrl: string | null;
  /** The Signer as the engine's server reaches it, for row 18 to attack; null for an engine the run did not start. */
  signer: SignerTarget | null;
  /** A blockhash captured when the run started, old enough by row 10 to have expired. */
  staleBlockhash: { blockhash: string; lastValidBlockHeight: number };
  key: (label: string) => string;
  /** Photographs a console page now, for a state the flow moves past, such as a hold. */
  shoot: (name: string, path: string) => Promise<string>;
  /** How long to leave a state on screen for someone watching the console; 0 by default. */
  paceMs: number;
};

export type Shot = { label: string; dispatchId: string; view: DispatchView };
export type Page = { name: string; path: string };
export type FlowResult = { dispatches: Shot[]; pages?: Page[]; notes: string[] };
export type Flow = { row: string; title: string; run: (ctx: FlowContext) => Promise<FlowResult> };

/** Thrown when a row cannot run against this engine; the runner records the reason. */
export class Skip extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = (d: DispatchView) => SETTLED.has(d.status);
const solana = new Connection(SOLANA_RPC_URL, 'confirmed');
const base = createPublicClient({ transport: http(BASE_RPC_URL) });
const WEI_SMALL = '1000000000000';

/** Tops a wallet up to `target`, or sends `floor` when it already holds that, so a rerun spends little. */
const topUp = (balance: bigint, target: bigint, floor: bigint) =>
  String(balance >= target ? floor : target - balance);

type ApprovalView = {
  approvals: number;
  threshold: number;
  state: string;
  /** Empty until the engine has read the Proposal from the chain. */
  approvers: unknown[];
  chainRef: { transactionIndex?: number; safeTxHash?: `0x${string}` };
};
const approvalOf = (d: DispatchView) =>
  (
    d.items?.find((i) => (i as { approval?: unknown }).approval) as
      { approval?: ApprovalView } | undefined
  )?.approval;

async function settle(ctx: FlowContext, label: string, body: unknown): Promise<Shot> {
  const dispatchId = await ctx.api.submit(ctx.key(label), body);
  return { label, dispatchId, view: await ctx.api.waitUntil(dispatchId, settled) };
}

/** Submits a payment list the company signed, under its id, and waits for it to end. */
async function settleSigned(
  ctx: FlowContext,
  label: string,
  from: { chain: 'solana' | 'base'; sender: string; address: string },
  payments: ListedPayment[],
): Promise<Shot & { list: string }> {
  const id = ctx.key(label);
  const list = signPayments({ id, network: NETWORK[from.chain], sender: from.address, payments });
  const { chain, sender } = from;
  const dispatchId = await ctx.api.submit(id, { chain, sender, signedPayments: list });
  return { label, dispatchId, list, view: await ctx.api.waitUntil(dispatchId, settled) };
}

function summarize(shot: Shot): string {
  const items = (shot.view.items ?? [])
    .map((i, n) => `#${n} ${i.status}${i.error ? ` ${i.error.code}` : ''}`)
    .join(', ');
  const kinds = (shot.view.timeline ?? []).map((t) => t.kind).join(' > ');
  return `${shot.label}: ${shot.view.status}${items ? ` [${items}]` : ''}${shot.view.error ? ` ${shot.view.error.code}` : ''}; timeline ${kinds}`;
}

async function arm(ctx: FlowContext, trap: Record<string, unknown>) {
  if (!ctx.proxyUrl) throw new Skip('the engine RPCs do not go through the flows proxy');
  const res = await fetch(`${ctx.proxyUrl}/__flows/arm`, {
    method: 'POST',
    body: JSON.stringify(trap),
  });
  if (res.status !== 204)
    throw new Error(`proxy refused ${JSON.stringify(trap)}: ${await res.text()}`);
}

async function proxyLog(ctx: FlowContext): Promise<string[]> {
  if (!ctx.proxyUrl) return [];
  const log = (await (await fetch(`${ctx.proxyUrl}/__flows/log`)).json()) as {
    trap: string;
    detail: string;
  }[];
  return log.map((l) => `proxy ${l.trap}: ${l.detail}`);
}

/**
 * Rows 15 and 16: two small payments from `treasury` that fit the allowance
 * its Approvers gave the engine's key, then a Dispatch of one that fits and
 * one that does not. The first must confirm with no Proposal at all, and the
 * second must wait for a vote as a whole.
 */
async function allowanceRow(
  ctx: FlowContext,
  row: {
    chain: 'solana' | 'base';
    /** The vault or the Safe, which a signed list names as its sender. */
    address: string;
    recipient: string;
    native: { asset: string; amount: string };
    token: { asset: string; address: string; amount: string; overLimit: string };
    /** Casts the votes a Proposal needs, and names it. */
    approve: (view: DispatchView) => Promise<string>;
  },
): Promise<FlowResult> {
  const pay = ({ asset, amount }: { asset: string; amount: string }) => ({
    type: 'payment',
    recipient: row.recipient,
    asset,
    amount,
  });
  const inside = SIGNED_ALLOWANCE
    ? await settleSigned(
        ctx,
        `${row.chain}-allowance-inside`,
        { chain: row.chain, sender: 'treasury', address: row.address },
        [
          { recipient: row.recipient, ...row.native },
          { recipient: row.recipient, asset: row.token.address, amount: row.token.amount },
        ],
      )
    : await settle(ctx, `${row.chain}-allowance-inside`, {
        chain: row.chain,
        sender: 'treasury',
        items: [pay(row.native), pay(row.token)],
      });
  if (inside.view.status !== 'confirmed' || approvalOf(inside.view))
    throw new Error(`the payment inside the allowance: ${summarize(inside)}`);

  const overId = await ctx.api.submit(ctx.key(`${row.chain}-allowance-over`), {
    chain: row.chain,
    sender: 'treasury',
    items: [pay(row.native), pay({ ...row.token, amount: row.token.overLimit })],
  });
  const proposed = (d: DispatchView) => (approvalOf(d)?.approvers.length ?? 0) > 0;
  const waiting = await ctx.api.waitUntil(overId, (d) => proposed(d) || settled(d), 4 * 60_000);
  if (!proposed(waiting) || waiting.items?.some((i) => !(i as { approval?: unknown }).approval)) {
    const ended = { label: `${row.chain}-allowance-over`, dispatchId: overId, view: waiting };
    throw new Error(
      `the Dispatch over the allowance did not wait for approval as a whole: ${summarize(ended)}`,
    );
  }
  const shot = await ctx.shoot('over-waiting', `/console/dispatches?dispatch=${overId}`);
  const proposal = await row.approve(waiting);
  const over: Shot = {
    label: `${row.chain}-allowance-over`,
    dispatchId: overId,
    view: await ctx.api.waitUntil(overId, settled, 6 * 60_000),
  };
  return {
    dispatches: [inside, over],
    pages: [{ name: 'senders', path: '/console/senders' }],
    notes: [`${proposal}; while awaiting: ${shot}`, summarize(inside), summarize(over)],
  };
}

export const FLOWS: Flow[] = [
  {
    row: '14',
    title:
      'Named Senders, part 1: the default Sender funds the second Sender and the relay wallets',
    async run(ctx) {
      const lamports = async (address: string) =>
        BigInt(await solana.getBalance(new PublicKey(address)));
      const wei = (address: `0x${string}`) => base.getBalance({ address });
      const relayBase = privateKeyToAccount(ctx.wallets.base.relayKey).address;
      const sol = await settle(ctx, 'payouts-sol', {
        chain: 'solana',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'SOL',
            amount: topUp(await lamports(ctx.wallets.solana.refunds), 10_000_000n, 1_000_000n),
          },
          {
            type: 'payment',
            recipient: ctx.wallets.solana.relay.publicKey.toBase58(),
            asset: 'SOL',
            amount: topUp(
              await lamports(ctx.wallets.solana.relay.publicKey.toBase58()),
              3_000_000n,
              1_000_000n,
            ),
          },
        ],
      });
      const eth = await settle(ctx, 'payouts-base', {
        chain: 'base',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.base.refunds,
            asset: 'ETH',
            amount: topUp(
              await wei(ctx.wallets.base.refunds),
              20_000_000_000_000n,
              BigInt(WEI_SMALL),
            ),
          },
          {
            type: 'payment',
            recipient: relayBase,
            asset: 'ETH',
            amount: topUp(await wei(relayBase), 20_000_000_000_000n, BigInt(WEI_SMALL)),
          },
        ],
      });
      return { dispatches: [sol, eth], notes: [summarize(sol), summarize(eth)] };
    },
  },
  {
    row: '1',
    title: 'Payments in a configured SPL token and a Token-2022 token',
    async run(ctx) {
      const shot = await settle(ctx, 'spl-and-2022', {
        chain: 'solana',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'FSPL',
            amount: '1500000',
          },
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'F22',
            amount: '2500000',
          },
        ],
      });
      return { dispatches: [shot], notes: [summarize(shot)] };
    },
  },
  {
    row: '2',
    title: 'Payment in an ERC-20 (a test token the run deployed)',
    async run(ctx) {
      const shot = await settle(ctx, 'erc20', {
        chain: 'base',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.base.refunds,
            asset: 'FLOW',
            amount: '1500000',
          },
        ],
      });
      return { dispatches: [shot], notes: [summarize(shot)] };
    },
  },
  {
    row: '3',
    title: 'Payment in an unconfigured asset: refused, then added from Assets and sent again',
    async run(ctx) {
      const before = await ctx.api.call('GET', '/v1/dispatches?limit=100');
      const reply = await ctx.api.call('POST', '/v1/dispatch', {
        key: ctx.key('unknown-asset'),
        body: {
          chain: 'base',
          items: [
            {
              type: 'payment',
              recipient: ctx.wallets.base.refunds,
              asset: 'USDT',
              amount: '1000000',
            },
          ],
        },
      });
      const after = await ctx.api.call('GET', '/v1/dispatches?limit=100');
      const activity = await ctx.api.call('GET', '/v1/activity', { operator: true });
      const count = (r: typeof before) => (r.body.dispatches as unknown[]).length;
      const mentions = JSON.stringify(activity.body).includes('USDT');
      const notes = [
        `POST answered ${reply.status} ${JSON.stringify(reply.body)}`,
        `dispatches listed before ${count(before)}, after ${count(after)}`,
        `activity record mentions USDT: ${mentions}`,
      ];
      const pages: Page[] = [
        { name: 'dispatches', path: '/console/dispatches' },
        { name: 'overview', path: '/console' },
        { name: 'activity', path: '/console/activity' },
      ];
      if (!ctx.extraToken) return { dispatches: [], pages, notes };

      // The spec's second half: the same request in a token the engine does not know yet,
      // refused, then the token added through the API and the same request sent again.
      const key = ctx.key('added-asset');
      const body = {
        chain: 'base',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.base.refunds,
            asset: EXTRA_TOKEN.symbol,
            amount: '2000000',
          },
        ],
      };
      const refused = await ctx.api.call('POST', '/v1/dispatch', { key, body });
      await ctx.shoot('rejected', '/console/rejected');
      const preview = await ctx.api.call('POST', '/v1/assets/preview', {
        operator: true,
        body: { chain: 'base', address: ctx.extraToken },
      });
      const added = await ctx.api.call('POST', '/v1/assets', {
        operator: true,
        body: { chain: 'base', address: ctx.extraToken, reason: 'flow-coverage run, row 3' },
      });
      if (added.status !== 201)
        throw new Error(`add asset: ${added.status} ${JSON.stringify(added.body)}`);
      const dispatchId = await ctx.api.submit(key, body);
      const shot: Shot = {
        label: 'added-asset',
        dispatchId,
        view: await ctx.api.waitUntil(dispatchId, settled),
      };
      return {
        dispatches: [shot],
        pages: [...pages, { name: 'assets', path: '/console/assets?chain=base' }],
        notes: [
          ...notes,
          `${EXTRA_TOKEN.symbol} first answered ${refused.status} ${JSON.stringify(refused.body)}`,
          `preview ${preview.status} ${JSON.stringify(preview.body)}`,
          `added ${added.status} as ${String(added.body.symbol)} (${String(added.body.name)})`,
          summarize(shot),
        ],
      };
    },
  },
  {
    row: '4',
    title: 'A Base call with value to a test contract the run deployed, its ABI added first',
    async run(ctx) {
      const registered = await ctx.api.call('POST', '/v1/contracts', {
        operator: true,
        body: {
          chain: 'base',
          address: ctx.assets.base.vault,
          label: 'FlowVault',
          reason: 'flow-coverage run, row 4',
          abi: FLOW_VAULT_ABI,
        },
      });
      if (registered.status !== 201)
        throw new Error(`register ABI: ${registered.status} ${JSON.stringify(registered.body)}`);
      const shot = await settle(ctx, 'call-value', {
        chain: 'base',
        items: [
          {
            type: 'call',
            to: ctx.assets.base.vault,
            data: encodeFunctionData({
              abi: FLOW_VAULT_ABI,
              functionName: 'deposit',
              args: ['flows row 4'],
            }),
            value: WEI_SMALL,
          },
        ],
      });
      return {
        dispatches: [shot],
        pages: [{ name: 'contracts', path: '/console/contracts?chain=base' }],
        notes: [`ABI registered: ${JSON.stringify(registered.body)}`, summarize(shot)],
      };
    },
  },
  {
    row: '5',
    title: 'A Solana program call: Memo plus a raw SPL transfer',
    async run(ctx) {
      const mint = new PublicKey(ctx.assets.solana.splMint);
      const owner = new PublicKey(ctx.wallets.solana.payouts);
      const ix = createTransferCheckedInstruction(
        getAssociatedTokenAddressSync(mint, owner),
        mint,
        getAssociatedTokenAddressSync(mint, new PublicKey(ctx.wallets.solana.refunds)),
        owner,
        250_000n,
        ctx.assets.solana.decimals,
        [],
        TOKEN_PROGRAM_ID,
      );
      const shot = await settle(ctx, 'memo-and-spl', {
        chain: 'solana',
        items: [
          {
            type: 'call',
            programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
            accounts: [],
            data: Buffer.from('flows row 5').toString('base64'),
          },
          {
            type: 'call',
            programId: ix.programId.toBase58(),
            accounts: ix.keys.map((k) => ({
              pubkey: k.pubkey.toBase58(),
              isSigner: k.isSigner,
              isWritable: k.isWritable,
            })),
            data: ix.data.toString('base64'),
          },
        ],
      });
      return { dispatches: [shot], notes: [summarize(shot)] };
    },
  },
  {
    row: '6',
    title: 'Relay on both chains: transactions signed outside the engine',
    async run(ctx) {
      const relay = ctx.wallets.solana.relay;
      const { blockhash, lastValidBlockHeight } = await solana.getLatestBlockhash('confirmed');
      const solTx = new Transaction({
        feePayer: relay.publicKey,
        blockhash,
        lastValidBlockHeight,
      }).add(
        SystemProgram.transfer({
          fromPubkey: relay.publicKey,
          toPubkey: new PublicKey(ctx.wallets.solana.payouts),
          lamports: 1_000_000,
        }),
      );
      solTx.sign(relay);
      const solShot = await settle(ctx, 'relay-solana', {
        chain: 'solana',
        mode: 'relay',
        signedTransaction: solTx.serialize().toString('base64'),
      });

      const account = privateKeyToAccount(ctx.wallets.base.relayKey);
      const block = await base.getBlock();
      const signed = await account.signTransaction({
        chainId: BASE_CHAIN_ID,
        type: 'eip1559',
        to: ctx.wallets.base.payouts,
        value: BigInt(WEI_SMALL),
        nonce: await base.getTransactionCount({ address: account.address, blockTag: 'pending' }),
        gas: 21_000n,
        maxFeePerGas: block.baseFeePerGas! * 2n + 1_000_000n,
        maxPriorityFeePerGas: 1_000_000n,
      });
      const baseShot = await settle(ctx, 'relay-base', {
        chain: 'base',
        mode: 'relay',
        signedTransaction: signed,
      });
      return { dispatches: [solShot, baseShot], notes: [summarize(solShot), summarize(baseShot)] };
    },
  },
  {
    row: '7',
    title: 'Bulk Call with allowFailure false, through an aggregator the run deployed',
    async run(ctx) {
      const shot = await settle(ctx, 'bulk-call', {
        chain: 'base',
        bulkCall: { aggregator: ctx.assets.base.aggregator, maxBatchSize: 10 },
        items: [
          { type: 'payment', recipient: ctx.wallets.base.refunds, asset: 'FLOW', amount: '500000' },
          { type: 'payment', recipient: ctx.wallets.base.refunds, asset: 'ETH', amount: WEI_SMALL },
        ],
      });
      return { dispatches: [shot], notes: [summarize(shot)] };
    },
  },
  {
    row: '8',
    title: 'Partial: one payment lands, one call reverts',
    async run(ctx) {
      const shot = await settle(ctx, 'partial', {
        chain: 'base',
        items: [
          { type: 'payment', recipient: ctx.wallets.base.refunds, asset: 'ETH', amount: WEI_SMALL },
          {
            type: 'call',
            to: ctx.assets.base.vault,
            data: encodeFunctionData({ abi: FLOW_VAULT_ABI, functionName: 'revertAlways' }),
            value: '0',
          },
        ],
      });
      return { dispatches: [shot], notes: [summarize(shot)] };
    },
  },
  {
    row: '9',
    title: 'Fee bump: Retry Policy on, a deliberately low starting fee',
    async run(ctx) {
      await arm(ctx, { trap: 'underpriced', ms: 20_000 });
      const shot = await settle(ctx, 'fee-bump', {
        chain: 'base',
        retryPolicy: true,
        items: [
          { type: 'payment', recipient: ctx.wallets.base.refunds, asset: 'ETH', amount: WEI_SMALL },
        ],
      });
      const bumped = (shot.view.timeline ?? []).some((t) => t.replaces);
      return {
        dispatches: [shot],
        notes: [
          summarize(shot),
          `a replacement transaction is in the timeline: ${bumped}`,
          ...(await proxyLog(ctx)),
        ],
      };
    },
  },
  {
    row: '11',
    title:
      'Squads multisig: a fresh 2-of-3; one approval, then the second; one Proposal left to time out',
    async run(ctx) {
      if (!ctx.multisigs) throw new Skip('the run made no Squads multisig (no multisigs.json)');
      const ms = ctx.multisigs.squads;
      const keys = squadsKeys();
      const fixture = {
        multisig: new PublicKey(ms.multisig),
        vault: new PublicKey(ms.vault),
        member: keys.member,
        voters: keys.voters,
        human: keys.member,
      };
      // The engine writes a Proposal down before it creates it, so a vote waits until it is on chain.
      const proposed = (d: DispatchView) => (approvalOf(d)?.approvers.length ?? 0) > 0;
      const votes = (n: number) => (d: DispatchView) =>
        (approvalOf(d)?.approvals ?? 0) >= n || settled(d);
      const moments: string[] = [];

      const approvedId = await ctx.api.submit(ctx.key('squads-approved'), {
        chain: 'solana',
        sender: 'treasury',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'SOL',
            amount: '1000000',
          },
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'FSPL',
            amount: '1000000',
          },
        ],
      });
      const index = approvalOf(await ctx.api.waitUntil(approvedId, proposed, 3 * 60_000))!.chainRef
        .transactionIndex!;
      moments.push(
        await ctx.shoot('approved-0-of-2', `/console/dispatches?dispatch=${approvedId}`),
      );
      await castVote(solana, fixture, keys.voters[0]!, index, 'approve');
      await ctx.api.waitUntil(approvedId, votes(1), 2 * 60_000);
      await sleep(ctx.paceMs);
      moments.push(
        await ctx.shoot('approved-1-of-2', `/console/dispatches?dispatch=${approvedId}`),
      );
      moments.push(
        await ctx.shoot(
          'approved-1-of-2-items',
          `/console/dispatches?dispatch=${approvedId}&tab=items`,
        ),
      );
      await castVote(solana, fixture, keys.voters[1]!, index, 'approve');
      const approved: Shot = {
        label: 'squads-approved',
        dispatchId: approvedId,
        view: await ctx.api.waitUntil(approvedId, settled, 4 * 60_000),
      };

      const timeoutId = await ctx.api.submit(ctx.key('squads-timeout'), {
        chain: 'solana',
        sender: 'treasury',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'SOL',
            amount: '500000',
          },
        ],
      });
      const timeoutIndex = approvalOf(await ctx.api.waitUntil(timeoutId, proposed, 3 * 60_000))!
        .chainRef.transactionIndex!;
      await castVote(solana, fixture, keys.voters[2]!, timeoutIndex, 'approve');
      await ctx.api.waitUntil(timeoutId, votes(1), 2 * 60_000);
      moments.push(await ctx.shoot('timeout-1-of-2', `/console/dispatches?dispatch=${timeoutId}`));
      const timedOut: Shot = {
        label: 'squads-timeout',
        dispatchId: timeoutId,
        view: await ctx.api.waitUntil(timeoutId, settled, 8 * 60_000),
      };
      return {
        dispatches: [approved, timedOut],
        pages: [{ name: 'senders', path: '/console/senders' }],
        notes: [
          `multisig ${ms.multisig}, vault ${ms.vault}, proposals ${index} and ${timeoutIndex}`,
          `while awaiting: ${moments.join(', ')}`,
          summarize(approved),
          summarize(timedOut),
        ],
      };
    },
  },
  {
    row: '12',
    title:
      'Safe multisig: a fresh 2-of-3 Safe; the engine proposes as a delegate, two owners confirm',
    async run(ctx) {
      if (!ctx.multisigs) throw new Skip('the run made no Safe (no multisigs.json)');
      const { owners } = safeKeys();
      const safeTxHashOf = (d: DispatchView) => approvalOf(d)?.chainRef.safeTxHash;
      const votes = (n: number) => (d: DispatchView) =>
        (approvalOf(d)?.approvals ?? 0) >= n || settled(d);
      const moments: string[] = [];
      const id = await ctx.api.submit(ctx.key('safe-approved'), {
        chain: 'base',
        sender: 'treasury',
        items: [
          { type: 'payment', recipient: ctx.wallets.base.refunds, asset: 'ETH', amount: WEI_SMALL },
          {
            type: 'payment',
            recipient: ctx.wallets.base.refunds,
            asset: 'FLOW',
            amount: '1000000',
          },
        ],
      });
      const safeTxHash = safeTxHashOf(
        await ctx.api.waitUntil(id, (d) => safeTxHashOf(d) !== undefined || settled(d), 4 * 60_000),
      );
      if (!safeTxHash) {
        const view = await ctx.api.getDispatch(id);
        return {
          dispatches: [{ label: 'safe-approved', dispatchId: id, view }],
          notes: [`never proposed: ${summarize({ label: 'safe-approved', dispatchId: id, view })}`],
        };
      }
      moments.push(await ctx.shoot('safe-0-of-2', `/console/dispatches?dispatch=${id}`));
      await confirmSafeTx(owners[0]!, safeTxHash);
      await ctx.api.waitUntil(id, votes(1), 4 * 60_000);
      await sleep(ctx.paceMs);
      moments.push(await ctx.shoot('safe-1-of-2', `/console/dispatches?dispatch=${id}`));
      await confirmSafeTx(owners[1]!, safeTxHash);
      const shot: Shot = {
        label: 'safe-approved',
        dispatchId: id,
        view: await ctx.api.waitUntil(id, settled, 6 * 60_000),
      };
      return {
        dispatches: [shot],
        notes: [
          `Safe ${ctx.multisigs.safe.safe}, safeTxHash ${safeTxHash}`,
          `while awaiting: ${moments.join(', ')}`,
          summarize(shot),
        ],
      };
    },
  },
  {
    row: '15',
    title:
      'Squads allowance: a payment inside the spending limit goes out without a vote, a bigger one waits for one',
    async run(ctx) {
      if (!ctx.multisigs) throw new Skip('the run made no Squads multisig (no multisigs.json)');
      const keys = squadsKeys();
      const fixture = {
        multisig: new PublicKey(ctx.multisigs.squads.multisig),
        vault: new PublicKey(ctx.multisigs.squads.vault),
        member: keys.member,
        voters: keys.voters,
        human: keys.member,
      };
      return allowanceRow(ctx, {
        chain: 'solana',
        address: ctx.multisigs.squads.vault,
        recipient: ctx.wallets.solana.payouts,
        native: { asset: 'SOL', amount: '500000' },
        token: {
          asset: 'FSPL',
          address: ctx.assets.solana.splMint,
          amount: '400000',
          overLimit: '2500000',
        },
        async approve(view) {
          const index = approvalOf(view)!.chainRef.transactionIndex!;
          for (const voter of keys.voters.slice(0, 2))
            await castVote(solana, fixture, voter, index, 'approve');
          return `proposal ${index}`;
        },
      });
    },
  },
  {
    row: '16',
    title:
      'Safe allowance: a payment inside the allowance goes out without a signature, a bigger one waits for two',
    async run(ctx) {
      if (!ctx.multisigs) throw new Skip('the run made no Safe (no multisigs.json)');
      const { owners } = safeKeys();
      return allowanceRow(ctx, {
        chain: 'base',
        address: ctx.multisigs.safe.safe,
        recipient: ctx.wallets.base.payouts,
        native: { asset: 'ETH', amount: '500000000000' },
        token: {
          asset: 'FLOW',
          address: ctx.assets.base.token,
          amount: '400000',
          overLimit: '2500000',
        },
        async approve(view) {
          const { safeTxHash } = approvalOf(view)!.chainRef;
          for (const owner of owners.slice(0, 2)) await confirmSafeTx(owner, safeTxHash!);
          return `safeTxHash ${safeTxHash}`;
        },
      });
    },
  },
  {
    row: '17',
    title: 'Signed payments: a key that pays only what the company signed for, on each chain',
    async run(ctx) {
      const { solana: onSolana, base: onBase } = ctx.wallets;
      const fund = (recipient: string, native: [string, string], tokens: string[]) => [
        { type: 'payment', recipient, asset: native[0], amount: native[1] },
        ...tokens.map((asset) => ({ type: 'payment', recipient, asset, amount: '1000000' })),
      ];
      const lamports = BigInt(await solana.getBalance(new PublicKey(onSolana.signed)));
      const wei = await base.getBalance({ address: onBase.signed });
      const funded = [
        await settle(ctx, 'fund-signed-sol', {
          chain: 'solana',
          items: fund(
            onSolana.signed,
            ['SOL', topUp(lamports, 20_000_000n, 1_000_000n)],
            ['FSPL', 'F22'],
          ),
        }),
        await settle(ctx, 'fund-signed-base', {
          chain: 'base',
          items: fund(
            onBase.signed,
            ['ETH', topUp(wei, 200_000_000_000_000n, 1_000_000_000_000n)],
            ['FLOW'],
          ),
        }),
      ];

      const notes = funded.map(summarize);
      const dispatches: Shot[] = [];
      for (const { chain, address, recipient, assets } of [
        {
          chain: 'solana' as const,
          address: onSolana.signed,
          recipient: onSolana.payouts,
          assets: ['SOL', ctx.assets.solana.splMint, ctx.assets.solana.token2022Mint],
        },
        {
          chain: 'base' as const,
          address: onBase.signed,
          recipient: onBase.payouts,
          assets: ['ETH', ctx.assets.base.token],
        },
      ]) {
        const unsigned = await ctx.api.call('POST', '/v1/dispatch', {
          key: ctx.key(`${chain}-unsigned`),
          body: {
            chain,
            sender: 'signed',
            items: [{ type: 'payment', recipient, asset: assets[0], amount: '1000000' }],
          },
        });
        if (unsigned.body.code !== 'SIGNED_PAYMENTS_REQUIRED')
          throw new Error(`an unsigned request: ${JSON.stringify(unsigned)}`);
        const shot = await settleSigned(
          ctx,
          `${chain}-signed`,
          { chain, sender: 'signed', address },
          assets.map((asset) => ({ recipient, asset, amount: '1000000' })),
        );
        if (shot.view.status !== 'confirmed') throw new Error(summarize(shot));
        const again = await ctx.api.submit(ctx.key(shot.label), {
          chain,
          sender: 'signed',
          signedPayments: shot.list,
        });
        if (again !== shot.dispatchId) throw new Error(`a repeat made a second Dispatch ${again}`);
        dispatches.push(shot);
        notes.push(`${chain}, unsigned: ${unsigned.status} ${String(unsigned.body.code)}`);
        notes.push(summarize(shot));
      }
      return { dispatches, pages: [{ name: 'senders', path: '/console/senders' }], notes };
    },
  },
  {
    row: '18',
    title: 'A hacked engine: with its Signer token and a real signed list, it still cannot steal',
    async run(ctx) {
      if (!ctx.signer)
        throw new Skip('the run did not start this engine, so it has no Signer token');
      const notes: string[] = [];
      const dispatches: Shot[] = [];

      const attack = async (
        chain: 'solana' | 'base',
        payment: ListedPayment,
        sender: string,
        attacker: string,
        attacksWith: (theft: Theft) => Promise<string[]>,
        replay: (theft: Theft) => Promise<string[]>,
        attackerBalance: () => Promise<bigint>,
      ) => {
        const id = ctx.key(`${chain}-after-attack`);
        const list = signPayments({ id, network: NETWORK[chain], sender, payments: [payment] });
        const { recipient, amount } = payment;
        const theft = { signer: ctx.signer!, sender, recipient, attacker, amount, list };
        for (const line of await attacksWith(theft)) notes.push(`${chain}: ${line}`);

        // The attacks used nothing up: the list still pays, once, through the honest engine.
        const dispatchId = await ctx.api.submit(id, {
          chain,
          sender: 'signed',
          signedPayments: list,
        });
        const view = await ctx.api.waitUntil(dispatchId, settled);
        const shot: Shot = { label: `${chain}-after-attack`, dispatchId, view };
        dispatches.push(shot);
        notes.push(summarize(shot));
        if (view.status !== 'confirmed') throw new Error(notes.join('\n'));
        for (const line of await replay(theft)) notes.push(`${chain}: ${line}`);
        const stolen = await attackerBalance();
        if (stolen !== 0n) throw new Error(`the attacker has ${stolen}`);
        notes.push(`${chain}: the attacker ${attacker} has 0`);
      };

      const thief = Keypair.generate().publicKey;
      await attack(
        'solana',
        { recipient: ctx.wallets.solana.payouts, asset: 'SOL', amount: '1000000' },
        ctx.wallets.solana.signed,
        thief.toBase58(),
        async (theft) => runAttacks(await solanaAttacks(solana, theft)),
        (theft) => replayUntilSettled(solanaReplay(solana, theft), 6 * 60_000),
        async () => BigInt(await solana.getBalance(thief)),
      );
      const baseThief = privateKeyToAccount(generatePrivateKey()).address;
      await attack(
        'base',
        { recipient: ctx.wallets.base.payouts, asset: 'ETH', amount: WEI_SMALL },
        ctx.wallets.base.signed,
        baseThief,
        (theft) => runAttacks(baseAttacks(base, ctx.assets.base.token, theft)),
        (theft) => replayUntilSettled(baseReplay(base, theft), 30 * 60_000),
        () => base.getBalance({ address: baseThief }),
      );
      return { dispatches, notes };
    },
  },
  {
    row: '13',
    title: 'Held, released and cancelled',
    async run(ctx) {
      const rule = await ctx.api.call('POST', '/v1/flag-rules', {
        operator: true,
        body: {
          name: 'Flows: SOL over 0.0015',
          chain: 'solana',
          kind: 'item_over',
          asset: 'SOL',
          limit: '0.0015',
          sender: 'payouts',
          reason: 'flow-coverage run, row 13',
        },
      });
      if (rule.status !== 201)
        throw new Error(`flag rule: ${rule.status} ${JSON.stringify(rule.body)}`);
      const held = async (label: string) => {
        const id = await ctx.api.submit(ctx.key(label), {
          chain: 'solana',
          items: [
            {
              type: 'payment',
              recipient: ctx.wallets.solana.refunds,
              asset: 'SOL',
              amount: '2000000',
            },
          ],
        });
        await ctx.api.waitUntil(id, (d) => d.status === 'held', 30_000);
        return id;
      };
      const releasedId = await held('released');
      const cancelledId = await held('cancelled');
      await sleep(ctx.paceMs);
      const heldShots = [
        await ctx.shoot('held-page', '/console/held'),
        await ctx.shoot('held-flow', `/console/dispatches?dispatch=${releasedId}`),
        await ctx.shoot('held-details', `/console/dispatches?dispatch=${releasedId}&tab=details`),
      ];
      const release = await ctx.api.call('POST', `/v1/dispatch/${releasedId}/release`, {
        operator: true,
        body: { reason: 'flow-coverage run: checked and fine' },
      });
      const cancel = await ctx.api.call('POST', `/v1/dispatch/${cancelledId}/cancel`, {
        body: { reason: 'flow-coverage run: not wanted' },
      });
      const disable = await ctx.api.call('PUT', `/v1/flag-rules/${rule.body.ruleId as string}`, {
        operator: true,
        body: {
          name: 'Flows: SOL over 0.0015',
          chain: 'solana',
          kind: 'item_over',
          asset: 'SOL',
          limit: '0.0015',
          sender: 'payouts',
          enabled: false,
          reason: 'flow-coverage run finished with it',
        },
      });
      const released: Shot = {
        label: 'released',
        dispatchId: releasedId,
        view: await ctx.api.waitUntil(releasedId, settled),
      };
      const cancelled: Shot = {
        label: 'cancelled',
        dispatchId: cancelledId,
        view: await ctx.api.getDispatch(cancelledId),
      };
      return {
        dispatches: [released, cancelled],
        pages: [{ name: 'activity', path: '/console/activity' }],
        notes: [
          `while held: ${heldShots.join(', ')}`,
          `release ${release.status}, cancel ${cancel.status}, rule disabled ${disable.status}`,
          summarize(released),
          summarize(cancelled),
        ],
      };
    },
  },
  {
    row: '14',
    title: 'Named Senders, part 2: the second Sender pays on each chain',
    async run(ctx) {
      const sol = await settle(ctx, 'refunds-sol', {
        chain: 'solana',
        sender: 'refunds',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.solana.payouts,
            asset: 'SOL',
            amount: '1000000',
          },
        ],
      });
      const eth = await settle(ctx, 'refunds-base', {
        chain: 'base',
        sender: 'refunds',
        items: [
          { type: 'payment', recipient: ctx.wallets.base.payouts, asset: 'ETH', amount: WEI_SMALL },
        ],
      });
      return {
        dispatches: [sol, eth],
        pages: [
          { name: 'senders', path: '/console/senders' },
          { name: 'dispatches-refunds', path: '/console/dispatches?sender=refunds' },
        ],
        notes: [summarize(sol), summarize(eth)],
      };
    },
  },
  {
    row: '10',
    title: 'Solana expiry and resend: the engine signs over a stale blockhash',
    async run(ctx) {
      const needed = ctx.staleBlockhash.lastValidBlockHeight + 150 + 10;
      while ((await solana.getBlockHeight('confirmed')) <= needed) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      await arm(ctx, { trap: 'staleBlockhash', ...ctx.staleBlockhash });
      const shot = await settle(ctx, 'expiry', {
        chain: 'solana',
        items: [
          {
            type: 'payment',
            recipient: ctx.wallets.solana.refunds,
            asset: 'SOL',
            amount: '1000000',
          },
        ],
      });
      return { dispatches: [shot], notes: [summarize(shot), ...(await proxyLog(ctx))] };
    },
  },
];
