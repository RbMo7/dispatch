import pino from 'pino';
import { createPublicClient, http } from 'viem';
import { describe, expect, it } from 'vitest';

import { registryFromConfig } from '../../asset-registry/configured-assets.js';
import { purchaseNonce } from '../../signer/purchase.js';
import type { PurchaseCheck } from '../chain-handler.js';
import { BasePurchases } from './purchases.js';
import { FakeBaseChain } from './test-support/fake-base-chain.js';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const BUYER = '0xaB18956b2fbB62e952021B700A28666127439366';
const VALID_BEFORE = 1_800_000_060n;

const check = (more: Partial<PurchaseCheck> = {}): PurchaseCheck => ({
  id: 'invoice-1',
  senderAddress: BUYER as PurchaseCheck['senderAddress'],
  asset: USDC,
  validBefore: new Date(Number(VALID_BEFORE) * 1000),
  askedAtBlock: '1000',
  ...more,
});

function setup() {
  const chain = new FakeBaseChain();
  chain.latest = { number: 1050n, timestamp: VALID_BEFORE - 10n };
  chain.safe = { number: 1020n, timestamp: VALID_BEFORE - 40n };
  const warnings: string[] = [];
  const purchases = new BasePurchases({
    client: createPublicClient({
      transport: http('http://rpc.invalid', { fetchFn: chain.fetch, retryCount: 0 }),
    }),
    signerClient: undefined,
    assets: registryFromConfig({ base: `USDC:${USDC}:6` }).forChain('base'),
    logger: pino(
      { level: 'warn' },
      { write: (line: string) => warnings.push((JSON.parse(line) as { msg: string }).msg) },
    ),
  });
  const outcomeOf = async (purchase = check()) => {
    const read = await purchases.readOutcomes([purchase]);
    if (!read.ok) throw new Error(read.error.message);
    return read.value[0];
  };
  return { chain, purchases, outcomeOf, warnings };
}

describe('what became of a signed purchase on Base (ADR-0071)', () => {
  it('is settled once the safe block has the payment, with its transaction', async () => {
    const { chain, outcomeOf } = setup();
    const transactionHash = chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1010n);

    expect(await outcomeOf()).toEqual({ status: 'settled', transactionHash });
  });

  it('is not settled while the payment is in a block newer than safe', async () => {
    const { chain, outcomeOf } = setup();
    chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1030n);

    expect(await outcomeOf()).toBeNull();

    chain.safe = { number: 1030n, timestamp: VALID_BEFORE - 20n };
    expect(await outcomeOf()).toMatchObject({ status: 'settled' });
  });

  it('is expired once the safe block itself is past the deadline', async () => {
    const { chain, outcomeOf } = setup();
    chain.safe = { number: 1050n, timestamp: VALID_BEFORE - 1n };
    expect(await outcomeOf()).toBeNull();

    chain.safe = { number: 1051n, timestamp: VALID_BEFORE };
    expect(await outcomeOf()).toEqual({ status: 'expired' });
  });

  it('never expires on a clock: a safe block that stops moving leaves it signed', async () => {
    const { chain, outcomeOf } = setup();
    chain.latest = { number: 9_000n, timestamp: VALID_BEFORE + 86_400n };
    chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1040n);

    expect(await outcomeOf()).toBeNull();
  });

  it('settles a payment taken in time even when it is only looked at after the deadline', async () => {
    const { chain, outcomeOf } = setup();
    chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1040n);
    chain.safe = { number: 9_000n, timestamp: VALID_BEFORE + 86_400n };

    expect(await outcomeOf()).toMatchObject({ status: 'settled' });
  });

  it('settles without a transaction when the log search is refused', async () => {
    const { chain, outcomeOf, warnings } = setup();
    chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1010n);
    chain.refuseLogs = true;

    expect(await outcomeOf()).toEqual({ status: 'settled', transactionHash: null });
    expect(warnings).toEqual(["could not search for a settled purchase's transaction"]);
  });

  it('finds a transaction on a later page of the log search', async () => {
    const { chain, outcomeOf } = setup();
    chain.safe = { number: 1_700n, timestamp: VALID_BEFORE };
    const transactionHash = chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1_450n);

    expect(await outcomeOf()).toEqual({ status: 'settled', transactionHash });
    expect(chain.logSearches).toEqual([1_000n, 1_200n, 1_400n]);
  });

  it('stops searching after 20 pages', async () => {
    const { chain, outcomeOf, warnings } = setup();
    chain.safe = { number: 90_000n, timestamp: VALID_BEFORE };
    chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 80_000n);

    expect(await outcomeOf()).toEqual({ status: 'settled', transactionHash: null });
    expect(chain.logSearches).toHaveLength(20);
    expect(warnings).toEqual(["a settled purchase's transaction was not found"]);
  });

  it('keeps purchases apart: by id and by who pays', async () => {
    const { chain, purchases } = setup();
    chain.takeAuthorization(BUYER, purchaseNonce('invoice-1'), 1010n);
    const other = '0x00000000000000000000000000000000000a11ce' as PurchaseCheck['senderAddress'];

    const read = await purchases.readOutcomes([
      check({ id: 'invoice-2' }),
      check(),
      check({ senderAddress: other }),
    ]);

    expect(read.ok && read.value.map((outcome) => outcome?.status)).toEqual([
      undefined,
      'settled',
      undefined,
    ]);
  });

  it('gives no outcome when the chain cannot be read', async () => {
    const purchases = new BasePurchases({
      client: createPublicClient({
        transport: http('http://rpc.invalid', {
          fetchFn: () => Promise.reject(new Error('down')),
          retryCount: 0,
        }),
      }),
      signerClient: undefined,
      assets: registryFromConfig().forChain('base'),
      logger: pino({ level: 'silent' }),
    });

    const read = await purchases.readOutcomes([check()]);

    expect(!read.ok && read.error.code).toBe('RPC_UNAVAILABLE');
  });
});

describe('what a purchase can be paid from (ADR-0071)', () => {
  it('reads the balance and the newest block', async () => {
    const { chain, purchases } = setup();
    chain.setTokenBalance(USDC, BUYER, 250n);

    expect(await purchases.readFunds(BUYER, USDC)).toEqual({
      ok: true,
      value: { balance: 250n, atBlock: '1050' },
    });
  });

  it('knows a listed token by its contract, and nothing for ETH or an unknown symbol', () => {
    const { purchases } = setup();

    expect(purchases.contractOf('USDC')).toBe(USDC);
    expect(purchases.contractOf('ETH')).toBeUndefined();
    expect(purchases.contractOf('DOGE')).toBeUndefined();
  });
});
