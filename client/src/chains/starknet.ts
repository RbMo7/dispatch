import type { Chain } from '../chain.js';
import { Refused, RpcError } from '../errors.js';
import { Link, type Endpoint, type LinkOptions } from '../link.js';

export type StarknetOptions = LinkOptions & {
  /** One RPC URL, or several, best first. */
  rpc: Endpoint | readonly Endpoint[];
  /** How often to look at a transaction in flight, in ms (default 1000). */
  pollMs?: number;
};

type Status = {
  finality_status: 'RECEIVED' | 'CANDIDATE' | 'PRE_CONFIRMED' | 'ACCEPTED_ON_L2' | 'ACCEPTED_ON_L1';
  execution_status?: 'SUCCEEDED' | 'REVERTED';
  failure_reason?: string;
};

const HASH_NOT_FOUND = 29;
const DUPLICATE = 59;
/** Validation failed for a reason that has nothing to do with the transaction. */
const UNEXPECTED = 63;

const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const BALANCE_OF = '0x2e4263afad30923c891518314c3c95dbe830a16874e8abc5777a9a20b54c76e';

const METHODS: Record<string, string> = {
  INVOKE: 'starknet_addInvokeTransaction',
  DECLARE: 'starknet_addDeclareTransaction',
  DEPLOY_ACCOUNT: 'starknet_addDeployAccountTransaction',
};

/** Starknet. `sign` returns `JSON.stringify` of the signed transaction in its RPC form, and its hash beside it when the SDK gives one. Balances are in STRK's smallest unit, or the token's. */
export function starknet(options: StarknetOptions): Chain<never> {
  const link = new Link(options.rpc, options);
  const get = <T>(method: string, params: unknown = []) => link.request<T>({ method, params });

  return {
    family: 'starknet',
    link,
    pollMs: options.pollMs ?? 1_000,
    resendMs: 10_000,
    abandonMs: 15 * 60_000,

    async broadcast(payload) {
      const transaction = JSON.parse(payload) as { type: string };
      const method = METHODS[transaction.type];
      if (!method) throw new Refused(`unknown transaction type ${transaction.type}`);
      const hash = await link.everywhere(async (node) => {
        try {
          const answer = await node.request<{ transaction_hash: string }>({
            method,
            params: [transaction],
          });
          return answer.transaction_hash;
        } catch (cause) {
          if (!(cause instanceof RpcError)) throw cause;
          if (cause.code === DUPLICATE) return undefined;
          if (cause.code === UNEXPECTED || cause.code === -32603) throw cause;
          throw new Refused(cause.message, cause.data);
        }
      });
      return hash ? { hash } : {};
    },

    async look(ref) {
      let status: Status;
      try {
        status = await get<Status>('starknet_getTransactionStatus', [ref.hash]);
      } catch (cause) {
        if (cause instanceof RpcError && cause.code === HASH_NOT_FOUND) return { state: 'missing' };
        throw cause;
      }
      const {
        finality_status: finality,
        execution_status: execution,
        failure_reason: reason,
      } = status;
      if (finality !== 'ACCEPTED_ON_L2' && finality !== 'ACCEPTED_ON_L1')
        return { state: 'pending' };
      if (execution === 'REVERTED')
        return { state: 'reverted', message: reason ?? 'it was reverted' };
      return { state: 'confirmed', final: finality === 'ACCEPTED_ON_L1' };
    },

    height: async () => BigInt(await get<number>('starknet_blockNumber')),

    async balance(address, token = STRK) {
      const [low = '0x0', high = '0x0'] = await get<string[]>('starknet_call', [
        { contract_address: token, entry_point_selector: BALANCE_OF, calldata: [address] },
        'latest',
      ]);
      return BigInt(low) + (BigInt(high) << 128n);
    },
  };
}
