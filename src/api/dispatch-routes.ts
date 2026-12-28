import type { FastifyPluginAsync } from 'fastify';

import type { ChainRegistry, RegisteredSender } from '../chain-registry/chain-registry.js';
import type { BulkCallPlan, ChainHandler } from '../chain-handler/chain-handler.js';
import type { Call, DispatchItem, Payment } from '../domain/call.js';
import type { Chain } from '../domain/chain.js';
import type { Dispatch } from '../domain/dispatch.js';
import type { DispatchError } from '../domain/errors.js';
import { NATIVE_ASSETS } from '../domain/known-asset.js';
import { err, ok, type Result } from '../domain/result.js';
import type { DispatchStore } from '../repository/dispatch-store.js';
import {
  listDispatchPage,
  listQuerySchema,
  parseListQuery,
  type RawListQuery,
} from './dispatch-list.js';
import { type ApproverLabelOf, readDispatchView } from './dispatch-view.js';
import { findHoldMatches } from './hold-check.js';
import { isRepeatOf, keyReused, type ManagedRequest } from './idempotency.js';
import type { AssetDecimals } from '../asset-registry/asset-registry.js';
import type { Known } from '../effects/view.js';
import {
  type ApiTokens,
  authedTokenKind,
  logOperatorAction,
  readReason,
  requireOperator,
  requireToken,
} from './operator-auth.js';
import { recordRejection } from './rejected-routes.js';
import { readSignedPayments, signedPaymentsProblem, withAssetSymbol } from './signed-payments.js';
import { isUuid } from './uuid.js';

export type DispatchRouteDeps = {
  store: DispatchStore;
  chainRegistry: ChainRegistry;
  tokens: ApiTokens;
  /** Applied when a request omits its own `retryPolicy` (ADR-0003). */
  defaultRetryPolicy: boolean;
  assetDecimals: AssetDecimals;
  /** ADR-0063: the Known Assets that name decoded amounts, and the registered contracts that explain calls and events. */
  known: Known;
  /** ADR-0070: the CAIP-2 id of the network a chain is on, when known, to refuse a signed payment list for another one. */
  networkIdOf?: (chain: Chain) => string | undefined;
};

type RouteError = { status: number; body: Record<string, unknown> };

function invalidRequest(message: string): RouteError {
  return { status: 400, body: { error: message } };
}

const postDispatchSchema = {
  body: {
    type: 'object',
    required: ['chain'],
    additionalProperties: false,
    properties: {
      chain: { type: 'string', enum: ['base', 'solana'] },
      /** ADR-0031: defaults to 'managed' when omitted, so every existing caller keeps working unchanged. */
      mode: { type: 'string', enum: ['managed', 'relay'] },
      retryPolicy: { type: 'boolean' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['type'],
          properties: { type: { type: 'string' } },
          additionalProperties: true,
        },
      },
      signedTransaction: { type: 'string' },
      /** ADR-0070: in place of `items`: the payments, signed by the caller's own system. */
      signedPayments: { type: 'string', minLength: 1 },
      /** ADR-0060: the name of the Sender a Managed Dispatch pays from; omitted, its chain's default. */
      sender: { type: 'string', minLength: 1 },
      /** #11 (ADR-0038): opt into Bulk Call through this caller-named aggregator. */
      bulkCall: {
        type: 'object',
        required: ['aggregator'],
        additionalProperties: false,
        properties: {
          aggregator: { type: 'string', minLength: 1 },
          maxBatchSize: { type: 'integer', minimum: 1 },
          allowFailure: { type: 'boolean' },
        },
      },
    },
  },
};

type PostDispatchBody = ManagedRequest & {
  mode?: 'managed' | 'relay';
  signedTransaction?: string;
};

const INTEGER_STRING = /^\d+$/;

/**
 * Turns one wire item into a DispatchItem — a `payment` item is translated
 * via the Chain Handler's `paymentToCall` (ADR-0028), with the original
 * Payment kept alongside the resulting Call so the Funding Check (ADR-0024)
 * can aggregate required funds later without decoding an opaque Call. A
 * `call` item's fields beyond `type` are already chain-shaped and
 * caller-owned (ADR-0018): they pass through untouched and carry no
 * Payment, but get the Chain Handler's cheap `validateCall` here, so a
 * malformed one is a 400 now rather than a failed item later.
 */
async function translateItem(
  handler: ChainHandler,
  raw: Record<string, unknown>,
  index: number,
): Promise<Result<DispatchItem, RouteError>> {
  const { type, ...rest } = raw;

  if (type === 'payment') {
    const { recipient, asset, amount } = rest;
    if (typeof recipient !== 'string' || typeof asset !== 'string' || typeof amount !== 'string') {
      return err(
        invalidRequest(
          `items[${index}]: a payment item requires string recipient, asset, and amount`,
        ),
      );
    }
    if (!INTEGER_STRING.test(amount)) {
      return err(invalidRequest(`items[${index}]: amount must be a non-negative integer string`));
    }
    const payment: Payment = { recipient, asset, amount };
    const translated = await handler.paymentToCall(payment);
    if (!translated.ok) return err({ status: 400, body: translated.error });
    return ok({ call: translated.value, payment });
  }

  if (type === 'call') {
    const call = rest as Call;
    const valid = await handler.validateCall(call);
    if (!valid.ok) return err({ status: 400, body: valid.error });
    return ok({ call, payment: null });
  }

  return err(
    invalidRequest(
      `items[${index}]: unknown item type "${String(type)}" — must be "payment" or "call"`,
    ),
  );
}

/** ADR-0070: whose signature a payment list for `sender` needs, by what the worker last read from the Signer; undefined when it needs none, or none was read. */
async function listKeysOf(
  store: DispatchStore,
  { chain, address, handler }: RegisteredSender,
): Promise<string[] | undefined> {
  const signingAddress = handler.approval?.proposerAddress ?? address;
  const key = signingAddress === null ? null : await store.getSignerKey(chain, signingAddress);
  return key && 'pins' in key.read ? key.read.pins.requireSignedPayments : undefined;
}

export const registerDispatchRoutes: FastifyPluginAsync<DispatchRouteDeps> = (app, deps) => {
  const { store, chainRegistry, tokens, defaultRetryPolicy, assetDecimals, known } = deps;
  const auth = requireToken(tokens);
  const nameOf = (chain: Chain, address: string) => chainRegistry.nameOf(chain, address);

  /** ADR-0070: a signed payment list as the `payment` items it stands for, in its own order. */
  const readItems = (
    jws: string,
    keys: string[] | undefined,
    request: Parameters<typeof signedPaymentsProblem>[1],
  ): Result<Record<string, unknown>[], DispatchError> => {
    const invalid = (problem: string) =>
      err({
        code: 'INVALID_SIGNED_PAYMENTS' as const,
        message: `signedPayments cannot be used: ${problem}`,
      });
    const list = readSignedPayments(jws, keys);
    if (!list.ok) return invalid(list.error);
    const problem = signedPaymentsProblem(list.value, request);
    if (problem !== undefined) return invalid(problem);
    const items: Record<string, unknown>[] = [];
    for (const [index, listed] of list.value.payments.entries()) {
      const payment = withAssetSymbol(request.chain, listed, known.assetAt);
      if (!payment) {
        return err({
          code: 'UNKNOWN_ASSET',
          message: `signedPayments: payments[${index}].asset "${listed.asset}" is not ${NATIVE_ASSETS[request.chain].symbol} or the address of an enabled asset`,
        });
      }
      items.push({ type: 'payment', ...payment });
    }
    return ok(items);
  };
  const approverLabelOf: ApproverLabelOf = (chain, sender, approver) =>
    chainRegistry.approverLabel(chain, sender, approver);

  app.post<{ Body: PostDispatchBody }>(
    '/v1/dispatch',
    { schema: postDispatchSchema, onRequest: auth, onSend: recordRejection(store, tokens) },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
        return reply.code(400).send({ error: 'Idempotency-Key header is required' });
      }

      const { chain, mode } = request.body;

      const registryResult = chainRegistry.get(chain);
      if (!registryResult.ok) {
        return reply.code(400).send(registryResult.error satisfies DispatchError);
      }

      if ((mode ?? 'managed') === 'relay') {
        const handler = registryResult.value;
        const { signedTransaction, items, retryPolicy, bulkCall, signedPayments, sender } =
          request.body;
        if (typeof signedTransaction !== 'string' || signedTransaction.length === 0) {
          return reply
            .code(400)
            .send({ error: 'a relay dispatch requires a string signedTransaction' });
        }
        if (
          items !== undefined ||
          retryPolicy !== undefined ||
          bulkCall !== undefined ||
          signedPayments !== undefined
        ) {
          return reply.code(400).send({
            error:
              'a relay dispatch accepts only chain and signedTransaction — no items, no retryPolicy, no bulkCall, no signedPayments',
          });
        }
        if (sender !== undefined) {
          return reply.code(400).send({
            error:
              'a relay dispatch has no Sender: it arrives already signed by its own wallet, so it takes no sender',
          });
        }

        // ADR-0032: cheap, RPC-free validation before ever persisting —
        // a malformed submission gets 400 immediately, never a queued row
        // that only fails later at broadcast.
        const validation = await handler.validateSignedTransaction(signedTransaction);
        if (!validation.ok) {
          return reply.code(400).send(validation.error satisfies DispatchError);
        }

        const relayDispatch = await store.createRelayDispatch({
          chain,
          idempotencyKey,
          signedTransaction,
        });

        if (
          relayDispatch.chain !== chain ||
          relayDispatch.signedTransaction !== signedTransaction
        ) {
          return reply
            .code(409)
            .send(keyReused(idempotencyKey, `the Dispatch ${relayDispatch.id}`));
        }
        return reply.code(202).send({ dispatchId: relayDispatch.id, status: relayDispatch.status });
      }

      const { retryPolicy, bulkCall, signedPayments } = request.body;
      let items = request.body.items ?? [];
      if (signedPayments !== undefined && (request.body.items || bulkCall)) {
        return reply.code(400).send({
          error: 'signedPayments takes the place of items, and has no Bulk Call mode',
        });
      }
      if (signedPayments === undefined && items.length === 0) {
        return reply.code(400).send({ error: 'items must be a non-empty array' });
      }

      // ADR-0021: a repeat gets its Dispatch whatever has changed since, such as an expired list or
      // a disabled asset: told only that, a caller could send the same payments under another key.
      const answer = (dispatch: Dispatch) =>
        isRepeatOf(dispatch, request.body, nameOf)
          ? reply.code(202).send({ dispatchId: dispatch.id, status: dispatch.status })
          : reply.code(409).send(keyReused(idempotencyKey, `the Dispatch ${dispatch.id}`));
      const existing = await store.findDispatchByIdempotencyKey(idempotencyKey);
      if (existing) return answer(existing);

      // ADR-0060: the Sender it pays from, and so the handler that builds its Calls.
      const sender = chainRegistry.resolveSender(chain, request.body.sender);
      if (!sender.ok) return reply.code(400).send(sender.error satisfies DispatchError);
      const { handler } = sender.value;

      const listKeys = await listKeysOf(store, sender.value);
      if (signedPayments !== undefined) {
        const listed = readItems(signedPayments, listKeys, {
          chain,
          idempotencyKey,
          network: deps.networkIdOf?.(chain),
          sender: sender.value.address,
          now: new Date(),
        });
        if (!listed.ok) return reply.code(400).send(listed.error satisfies DispatchError);
        items = listed.value;
      } else if (listKeys && !handler.approval) {
        // A Multisig Sender's unsigned Dispatch goes to its Approvers instead.
        return reply.code(400).send({
          code: 'SIGNED_PAYMENTS_REQUIRED',
          message: `the Sender "${sender.value.name}" pays only from a signed payment list: send signedPayments instead of items`,
        } satisfies DispatchError);
      }

      const translated: DispatchItem[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item) continue;
        const result = await translateItem(handler, item, i);
        if (!result.ok) {
          return reply.code(result.error.status).send(result.error.body);
        }
        translated.push(result.value);
      }

      // #94 (ADR-0054): a Multisig Sender only proposes transfers it can describe. The claim-time
      // `planBundles` stays as the safety net, but there it fails every Call of the Dispatch, after
      // the caller already holds a 202 — so ask the same pure planner about each item here.
      if (handler.approval) {
        if (bulkCall !== undefined) {
          return reply.code(400).send({
            code: 'CHAIN_REJECTED',
            message: `chain ${chain} is in multisig mode, which has no Bulk Call mode: every transfer is its own item in a Proposal`,
          } satisfies DispatchError);
        }
        for (let i = 0; i < translated.length; i++) {
          const item = translated[i];
          if (!item) continue;
          const plan = handler.approval.planBundles([item.call]);
          if (!plan.ok) {
            return reply.code(400).send({
              ...plan.error,
              message: `items[${i}]: ${plan.error.message} (a multisig Sender only proposes native and known-token transfers)`,
            } satisfies DispatchError);
          }
        }
      }

      // #11 (ADR-0038): the Chain Handler both signals Bulk Call support (by
      // having validateBulkCall at all) and checks the request against its
      // items — resolving the batch size and who funds each item.
      let bulkCallPlan: BulkCallPlan | undefined;
      if (bulkCall !== undefined) {
        if (!handler.validateBulkCall) {
          return reply.code(400).send({ error: `chain ${chain} has no Bulk Call mode` });
        }
        const planResult = await handler.validateBulkCall(bulkCall, translated);
        if (!planResult.ok) {
          return reply.code(400).send(planResult.error satisfies DispatchError);
        }
        bulkCallPlan = planResult.value;
        translated.forEach((item, index) => {
          const fundedBy = bulkCallPlan?.fundedBy[index];
          if (fundedBy) item.fundedBy = fundedBy;
        });
      }

      const dispatch = await store.createDispatch({
        chain,
        idempotencyKey,
        items: translated,
        retryPolicy: retryPolicy ?? defaultRetryPolicy,
        bulkCall: bulkCallPlan?.bulkCall ?? null,
        signedPayments: signedPayments ?? null,
        senderAddress: sender.value.address,
        hold: await findHoldMatches(
          store,
          { chain, senderAddress: sender.value.address, items: translated },
          new Date(),
        ),
      });

      // Two requests racing on one key: the loser reads back the winner's Dispatch.
      return answer(dispatch);
    },
  );

  app.get<{ Querystring: RawListQuery }>(
    '/v1/dispatches',
    { onRequest: auth, schema: { querystring: listQuerySchema } },
    async (request, reply) => {
      const filter = parseListQuery(request.query);
      if (!filter.ok) return reply.code(400).send({ error: filter.error });
      const { sender } = request.query;
      if (sender === undefined) {
        return reply.send(await listDispatchPage(store, filter.value, assetDecimals, nameOf));
      }
      // ADR-0060: names are unique per chain, so a name without `chain` covers every chain's Sender of that name.
      const senders = chainRegistry.senders.flatMap((s) =>
        s.name === sender && s.address && (!filter.value.chain || s.chain === filter.value.chain)
          ? [{ chain: s.chain, address: s.address }]
          : [],
      );
      if (senders.length === 0) {
        return reply.code(400).send({
          code: 'UNKNOWN_SENDER',
          message: `no Sender named "${sender}"${filter.value.chain ? ` on ${filter.value.chain}` : ''}`,
        } satisfies DispatchError);
      }
      return reply.send(
        await listDispatchPage(store, { ...filter.value, senders }, assetDecimals, nameOf),
      );
    },
  );

  app.get<{ Params: { id: string }; Querystring: { include?: unknown } }>(
    '/v1/dispatch/:id',
    { onRequest: auth },
    async (request, reply) => {
      if (!isUuid(request.params.id)) return reply.code(404).send({ error: 'not found' });
      const view = await readDispatchView(store, request.params.id, assetDecimals, {
        known,
        timeline: request.query.include === 'timeline',
        nameOf,
        approverLabelOf,
      });
      if (!view) return reply.code(404).send({ error: 'not found' });
      return reply.send(view);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/dispatch/:id/cancel',
    { onRequest: auth },
    async (request, reply) => {
      if (!isUuid(request.params.id)) return reply.code(404).send({ error: 'not found' });
      const reason = readReason(request.body);
      if (!reason.ok) return reply.code(400).send({ error: reason.error });
      const actor = { tokenKind: authedTokenKind(request, tokens), reason: reason.value };
      const outcome = await store.cancelDispatch(request.params.id, actor);
      if (outcome === 'not_found') return reply.code(404).send({ error: 'not found' });
      if (outcome === 'cancelled') logOperatorAction(request, 'cancel', request.params.id, actor);
      if (outcome === 'already_claimed') {
        return reply.code(409).send({
          code: 'ALREADY_CLAIMED',
          message: 'the engine has already claimed this Dispatch, so it can no longer be cancelled',
        });
      }
      return reply.send(
        await readDispatchView(store, request.params.id, assetDecimals, {
          known,
          nameOf,
          approverLabelOf,
        }),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/dispatch/:id/release',
    { onRequest: requireOperator(tokens) },
    async (request, reply) => {
      if (!isUuid(request.params.id)) return reply.code(404).send({ error: 'not found' });
      const reason = readReason(request.body);
      if (!reason.ok) return reply.code(400).send({ error: reason.error });
      if (reason.value === null) {
        return reply.code(400).send({ error: 'reason: required, a non-empty string' });
      }
      const outcome = await store.releaseDispatch(request.params.id, reason.value);
      if (outcome === 'not_found') return reply.code(404).send({ error: 'not found' });
      if (outcome === 'not_held') {
        return reply.code(409).send({
          code: 'NOT_HELD',
          message: 'this Dispatch is not held, so there is nothing to release',
        });
      }
      logOperatorAction(request, 'release', request.params.id, {
        tokenKind: 'operator',
        reason: reason.value,
      });
      return reply.send(
        await readDispatchView(store, request.params.id, assetDecimals, {
          known,
          nameOf,
          approverLabelOf,
        }),
      );
    },
  );

  return Promise.resolve();
};
