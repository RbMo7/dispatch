import type { Chain, Sighting } from './chain.js';
import { Refused, TransportError } from './errors.js';
import { Link, type HttpAnswer, type LinkOptions } from './link.js';

export type EngineOptions = LinkOptions & {
  /** Where the Dispatch engine answers, such as `http://localhost:8420`. */
  url: string;
  /** Its `AUTH_TOKEN`. Whoever holds it can spend from the engine's Senders, so keep it on a server and never in a page. */
  token: string;
  /** How often to read a Dispatch in flight, in ms (default 2000). */
  pollMs?: number;
};

export type DispatchItemRequest =
  | { type: 'payment'; recipient: string; asset: string; amount: string }
  | { type: 'call'; to: string; data: string; value?: string }
  | {
      type: 'call';
      programId: string;
      accounts: readonly { pubkey: string; isSigner: boolean; isWritable: boolean }[];
      data: string;
    };

/** The body of `POST /v1/dispatch`: payments and calls for the engine to build and sign, or a transaction someone else signed. */
export type DispatchRequest =
  | {
      chain: string;
      items: readonly DispatchItemRequest[];
      sender?: string;
      retryPolicy?: boolean;
      bulkCall?: { aggregator: string; maxBatchSize?: number; allowFailure?: boolean };
    }
  | { chain: string; mode: 'relay'; signedTransaction: string };

type ItemView = {
  status: string;
  transactionHash: string | null;
  error: { code: string; message: string } | null;
};
type DispatchView = { status: string; items?: ItemView[] } & Partial<ItemView>;

/**
 * A Dispatch engine, used like any other chain: `send({ request })` instead of
 * `send({ sign })`. The engine holds the keys, orders the nonces, raises fees
 * and asks approvers, and keeps going when this process does not. The
 * transaction's id is the Dispatch's idempotency key, so asking twice never
 * pays twice. Its `hash` is the Dispatch's id, and `detail` is the Dispatch
 * with every item's own status and hash.
 */
export function engine(options: EngineOptions): Chain<never, DispatchRequest> {
  const { url, token } = options;
  const link = new Link({ url, headers: { authorization: `Bearer ${token}` } }, options);
  const noBlocks = () =>
    Promise.reject(
      new Error('an engine has no blocks or balances of its own: read them from the chain'),
    );

  return {
    family: 'engine',
    link,
    pollMs: options.pollMs ?? 2_000,
    resendMs: 5_000,
    // Once the engine has it, it is the engine that gives up, never this client.
    abandonMs: 24 * 60 * 60_000,

    encode: (request) => JSON.stringify(request),

    async broadcast(payload, { id }) {
      const answer = await link.everywhere(async (node) => {
        const reply = await node.http('/v1/dispatch', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': id },
          body: payload,
        });
        if (reply.status === 202) return reply.json<{ dispatchId: string }>();
        throw new Refused(reasonOf(reply), bodyOf(reply));
      });
      return { hash: answer.dispatchId };
    },

    async look(ref) {
      const reply = await link.http(`/v1/dispatch/${ref.hash}`);
      if (reply.status === 404) return { state: 'missing' };
      if (reply.status !== 200) throw new TransportError(reasonOf(reply), reply.status);
      return sightingOf(reply.json<DispatchView>());
    },

    height: noBlocks,
    balance: noBlocks,
  };
}

function sightingOf(dispatch: DispatchView): Sighting {
  const { status } = dispatch;
  const items: Partial<ItemView>[] = dispatch.items ?? [dispatch];
  const detail = dispatch;
  const unsure = items.filter((item) => item.status === 'abandoned');
  const reason = items.find((item) => item.error)?.error;
  switch (status) {
    case 'confirmed':
      return { state: 'confirmed', final: true, detail };
    case 'cancelled':
      return {
        state: 'dead',
        reason: 'CANCELLED',
        message: 'cancelled before it was claimed. Nothing was sent.',
        detail,
      };
    case 'partial': {
      const landed = items.filter((item) => item.status === 'confirmed').length;
      return {
        state: 'reverted',
        code: 'PARTIAL',
        message: `${landed} of ${items.length} items landed. Send only the failed ones again.`,
        detail,
      };
    }
    case 'failed':
    case 'abandoned':
      // The engine sums an all-abandoned Dispatch up as failed, and an abandoned item may still land.
      if (unsure.length > 0) {
        return {
          state: 'lost',
          message: `the engine stopped waiting for ${unsure.length} of ${items.length} items. They may still land.`,
          detail,
        };
      }
      return {
        state: 'reverted',
        message: reason ? `${reason.code}: ${reason.message}` : 'every item failed',
        detail,
      };
    default: {
      const waiting = items.some((item) => item.status === 'awaiting_approval');
      return { state: 'held', stage: waiting ? 'awaiting_approval' : status, detail };
    }
  }
}

function bodyOf(reply: HttpAnswer): unknown {
  try {
    return reply.json();
  } catch {
    return reply.text;
  }
}

function reasonOf(reply: HttpAnswer): string {
  const body = bodyOf(reply) as { code?: string; message?: string; error?: string } | string;
  if (typeof body === 'string') return `HTTP ${reply.status}`;
  const words = body.message ?? body.error ?? `HTTP ${reply.status}`;
  return body.code ? `${body.code}: ${words}` : words;
}
