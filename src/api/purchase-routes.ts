import type { FastifyPluginAsync } from 'fastify';
import { getAddress } from 'viem';

import type { ChainRegistry, RegisteredSender } from '../chain-registry/chain-registry.js';
import { CHAINS, type Chain } from '../domain/chain.js';
import type { DispatchError } from '../domain/errors.js';
import { type Purchase, PURCHASE_STATUSES, type PurchaseStatus } from '../domain/purchase.js';
import { err, ok, type Result } from '../domain/result.js';
import type { DispatchStore } from '../repository/dispatch-store.js';
import type { NewPurchase } from '../repository/purchase-store.js';
import { purchaseNonce, purchaseToken } from '../signer/purchase.js';
import { decodeCursor, DEFAULT_LIST_LIMIT, encodeCursor, MAX_LIST_LIMIT } from './dispatch-list.js';
import { isRepeatPurchase, keyReused } from './idempotency.js';
import { type ApiTokens, requireToken } from './operator-auth.js';
import { isEvmAddress, readSellerList, sellerOn } from './seller-list.js';
import { signedListProblem } from './signed-list.js';

/** How long the caller waits for the worker to sign before it is told `queued`. */
const WAIT_MS = 10_000;
/** How often the API looks, while a caller waits. */
const LOOK_EVERY_MS = 100;
/** The longest the Signer lets a seller take. */
const MAX_TIMEOUT_SECONDS = 60 * 60;
const UINT256_MAX = 2n ** 256n - 1n;

/** An id is also in the path of `GET /v1/purchases/{id}`, so it needs no escaping there. */
const PURCHASE_ID = /^[\w.:~-]{1,100}$/;

export type PurchaseRouteDeps = {
  store: Pick<DispatchStore, 'purchases' | 'getSignerKey'>;
  chainRegistry: ChainRegistry;
  tokens: ApiTokens;
  /** The CAIP-2 id of the network a chain is on, when known. */
  networkIdOf?: ((chain: Chain) => string | undefined) | undefined;
  /** Injectable so a test need not wait the full ten seconds. */
  purchaseWaitMs?: number | undefined;
};

type PostPurchaseBody = {
  chain: Chain;
  sender?: string;
  x402Version: number;
  /** The seller's own entry, unchanged. Only what decides something is read. */
  paymentRequirements: {
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    maxTimeoutSeconds: number;
    extra?: Record<string, unknown> | null;
  };
  sellerList: string;
  resource?: string;
};

const postPurchaseSchema = {
  body: {
    type: 'object',
    required: ['chain', 'x402Version', 'paymentRequirements', 'sellerList'],
    additionalProperties: false,
    properties: {
      chain: { type: 'string', enum: CHAINS },
      sender: { type: 'string', minLength: 1 },
      x402Version: { type: 'integer' },
      paymentRequirements: {
        type: 'object',
        required: ['scheme', 'network', 'amount', 'asset', 'payTo', 'maxTimeoutSeconds'],
        additionalProperties: true,
        properties: {
          scheme: { type: 'string' },
          network: { type: 'string' },
          amount: { type: 'string' },
          asset: { type: 'string' },
          payTo: { type: 'string' },
          maxTimeoutSeconds: { type: 'integer', minimum: 1 },
          extra: { type: ['object', 'null'] },
        },
      },
      sellerList: { type: 'string', minLength: 1 },
      // Postgres stores no NUL in text.
      resource: { type: 'string', maxLength: 2048, pattern: '^[^\\u0000]*$' },
    },
  },
};

const listQuerySchema = {
  type: 'object',
  properties: {
    cursor: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
    status: { type: 'string', enum: PURCHASE_STATUSES },
    sender: { type: 'string', minLength: 1 },
  },
};

type RawListQuery = { cursor?: string; limit?: number; status?: PurchaseStatus; sender?: string };

/** What the seller asks for, in the engine's own spelling, or why it cannot be paid. */
function readPrice(
  { x402Version, paymentRequirements: price }: PostPurchaseBody,
  networkId: string | undefined,
): Result<
  Pick<NewPurchase, 'network' | 'asset' | 'payTo' | 'amount' | 'maxTimeoutSeconds'>,
  DispatchError | { error: string }
> {
  const unsupported = (message: string) => err({ code: 'UNSUPPORTED_PURCHASE' as const, message });
  const { scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra } = price;
  if (x402Version !== 2) return unsupported(`x402 version ${x402Version} is not supported, only 2`);
  if (scheme !== 'exact') return unsupported(`the scheme "${scheme}" is not supported, only exact`);
  const method = extra?.assetTransferMethod ?? 'eip3009';
  if (method !== 'eip3009') {
    return unsupported(`the assetTransferMethod ${JSON.stringify(method)} is not supported`);
  }
  const flow = extra?.paymentFlow ?? 'authorization';
  if (flow !== 'authorization') {
    return unsupported(`the paymentFlow ${JSON.stringify(flow)} is not supported`);
  }
  if (networkId !== undefined && network !== networkId) {
    return unsupported(`the seller is paid on ${network}, and this engine is on ${networkId}`);
  }
  if (maxTimeoutSeconds > MAX_TIMEOUT_SECONDS) {
    return unsupported(
      `the seller asks for ${maxTimeoutSeconds} seconds to take the payment, over the ${MAX_TIMEOUT_SECONDS} the Signer allows`,
    );
  }
  if (!isEvmAddress(asset) || !purchaseToken(network, asset)) {
    return unsupported(
      `only USDC on Base or Base Sepolia can be spent, not ${asset} on ${network}`,
    );
  }
  if (!isEvmAddress(payTo)) {
    return err({ error: 'paymentRequirements.payTo must be an address' });
  }
  if (!/^\d{1,78}$/.test(amount) || BigInt(amount) === 0n || BigInt(amount) > UINT256_MAX) {
    return err({
      error:
        'paymentRequirements.amount must be a positive whole number of base units, as a string',
    });
  }
  return ok({
    network,
    asset: getAddress(asset),
    payTo: getAddress(payTo),
    amount: BigInt(amount).toString(),
    maxTimeoutSeconds,
  });
}

/** `payload` is what an x402 client puts in its `PAYMENT-SIGNATURE` header, exactly as it is. */
function payloadOf(purchase: Purchase) {
  if (purchase.signature === null || purchase.validBefore === null) return {};
  return {
    payload: {
      signature: purchase.signature,
      authorization: {
        from: getAddress(purchase.senderAddress),
        to: purchase.payTo,
        value: purchase.amount,
        validAfter: '0',
        validBefore: String(purchase.validBefore.getTime() / 1000),
        nonce: purchaseNonce(purchase.id),
      },
    },
  };
}

/**
 * ADR-0071: `/v1/purchases`. The API stores a purchase and waits for the
 * worker to have it signed: it never calls the Signer itself (ADR-0059). Its
 * own checks are for a better error; only the Signer's protect the money.
 */
export const registerPurchaseRoutes: FastifyPluginAsync<PurchaseRouteDeps> = (app, deps) => {
  const { store, chainRegistry, tokens, networkIdOf, purchaseWaitMs = WAIT_MS } = deps;
  const auth = requireToken(tokens);

  /** Without `payload`: whoever holds one can claim what was bought, so only the single read adds it. */
  const view = (purchase: Purchase) => {
    const list = readSellerList(purchase.sellerList);
    const seller = list.ok ? sellerOn(list.value, purchase) : undefined;
    return {
      purchaseId: purchase.id,
      status: purchase.status,
      chain: purchase.chain,
      sender: {
        name: chainRegistry.nameOf(purchase.chain, purchase.senderAddress),
        address: purchase.senderAddress,
      },
      network: purchase.network,
      asset: purchase.asset,
      amount: purchase.amount,
      payTo: purchase.payTo,
      sellerName: seller?.name ?? null,
      sellerListId: list.ok ? list.value.id : null,
      resource: purchase.resource,
      createdAt: purchase.createdAt.toISOString(),
      validBefore: purchase.validBefore?.toISOString() ?? null,
      transactionHash: purchase.transactionHash,
      // While it is queued this is only what stopped the last try.
      error: purchase.status === 'failed' ? purchase.error : null,
    };
  };

  /** The Sender that pays and the keys its seller lists are signed with, when the worker has read them. */
  const readBuyer = async (
    chain: Chain,
    name: string | undefined,
  ): Promise<Result<RegisteredSender & { keys: string[] | undefined }, DispatchError>> => {
    const sender = chainRegistry.resolveSender(chain, name);
    if (!sender.ok) return sender;
    const { address, handler } = sender.value;
    if (!handler.purchases) {
      return err({ code: 'UNSUPPORTED_PURCHASE', message: 'x402 purchases are paid on Base only' });
    }
    const notAllowed = (why: string) =>
      err({
        code: 'PURCHASES_NOT_ALLOWED' as const,
        message: `the Sender "${sender.value.name}" cannot buy: ${why}`,
      });
    if (handler.approval || address === null) {
      return notAllowed('a multisig signs no purchases, only a plain Sender does');
    }
    const key = await store.getSignerKey(chain, address);
    const pins = key && 'pins' in key.read ? key.read.pins : undefined;
    if (pins && !pins.allowSignedSellers) {
      return notAllowed("its key has no allowSignedSellers in the Signer's policy");
    }
    return ok({ ...sender.value, keys: pins?.allowSignedSellers });
  };

  const readRequest = async (
    id: string,
    body: PostPurchaseBody,
  ): Promise<Result<NewPurchase, DispatchError | { error: string }>> => {
    const { chain, sellerList, resource } = body;
    const buyer = await readBuyer(chain, body.sender);
    if (!buyer.ok) return buyer;
    const networkId = networkIdOf?.(chain);
    const price = readPrice(body, networkId);
    if (!price.ok) return price;

    const senderAddress = buyer.value.address as Purchase['senderAddress'];
    const invalid = (problem: string) =>
      err({
        code: 'INVALID_SELLER_LIST' as const,
        message: `sellerList cannot be used: ${problem}`,
      });
    const list = readSellerList(sellerList, buyer.value.keys);
    if (!list.ok) return invalid(list.error);
    const problem = signedListProblem(list.value, {
      chain,
      network: price.value.network,
      sender: senderAddress,
      now: new Date(),
    });
    if (problem !== undefined) return invalid(problem);
    const seller = sellerOn(list.value, price.value);
    if (!seller) return invalid(`${price.value.payTo} is not a seller on it for this asset`);
    if (BigInt(price.value.amount) > seller.maxPerPayment) {
      return invalid(
        `${price.value.amount} is over the seller's maxPerPayment ${seller.maxPerPayment}`,
      );
    }
    return ok({ id, chain, senderAddress, ...price.value, sellerList, resource: resource ?? null });
  };

  /** The purchase once it has left `queued`, or as it is when the caller has waited long enough. */
  const signedOrLate = async (purchase: Purchase): Promise<Purchase> => {
    const until = Date.now() + purchaseWaitMs;
    let latest = purchase;
    while (latest.status === 'queued' && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
      latest = (await store.purchases.get(purchase.id)) ?? latest;
    }
    return latest;
  };

  app.post<{ Body: PostPurchaseBody }>(
    '/v1/purchases',
    { schema: postPurchaseSchema, onRequest: auth },
    async (request, reply) => {
      const id = request.headers['idempotency-key'];
      if (typeof id !== 'string' || id.length === 0) {
        return reply.code(400).send({ error: 'Idempotency-Key header is required' });
      }
      if (!PURCHASE_ID.test(id)) {
        return reply.code(400).send({
          error: 'the Idempotency-Key must be 1 to 100 letters, digits or any of . _ : ~ -',
        });
      }
      // ADR-0021: a repeat gets its purchase, even once its list has expired: told only that, a caller would pay again under a new id.
      let purchase = await store.purchases.get(id);
      if (!purchase) {
        const wanted = await readRequest(id, request.body);
        if (!wanted.ok) return reply.code(400).send(wanted.error);
        purchase = await store.purchases.create(wanted.value);
      }
      // Checked after `create` too: another request may have taken the key meanwhile.
      if (
        !isRepeatPurchase(purchase, request.body, (chain, at) => chainRegistry.nameOf(chain, at))
      ) {
        return reply.code(409).send(keyReused(id, 'a purchase'));
      }
      const latest = await signedOrLate(purchase);
      return reply
        .code(latest.status === 'queued' ? 202 : 200)
        .send({ ...view(latest), ...payloadOf(latest) });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/purchases/:id',
    { onRequest: auth },
    async (request, reply) => {
      const purchase = await store.purchases.get(request.params.id);
      if (!purchase) return reply.code(404).send({ error: 'not found' });
      return reply.send({ ...view(purchase), ...payloadOf(purchase) });
    },
  );

  app.get<{ Querystring: RawListQuery }>(
    '/v1/purchases',
    { onRequest: auth, schema: { querystring: listQuerySchema } },
    async (request, reply) => {
      const { cursor: rawCursor, limit = DEFAULT_LIST_LIMIT, status, sender } = request.query;
      const after =
        rawCursor === undefined ? null : decodeCursor(rawCursor, (id) => PURCHASE_ID.test(id));
      if (rawCursor !== undefined && after === null) {
        return reply.code(400).send({ error: 'cursor is not one this API issued' });
      }
      const senders = chainRegistry.senders.flatMap(({ chain, name, address }) =>
        name === sender && address ? [{ chain, address }] : [],
      );
      if (sender !== undefined && senders.length === 0) {
        return reply.code(400).send({
          code: 'UNKNOWN_SENDER',
          message: `no Sender named "${sender}"`,
        } satisfies DispatchError);
      }
      const page = await store.purchases.list({
        after,
        limit: limit + 1,
        ...(status ? { status } : {}),
        ...(sender === undefined ? {} : { senders }),
      });
      const shown = page.slice(0, limit);
      const last = shown.at(-1);
      return reply.send({
        purchases: shown.map(({ purchase }) => view(purchase)),
        nextCursor: page.length > limit && last ? encodeCursor(last.cursor) : null,
      });
    },
  );

  return Promise.resolve();
};
