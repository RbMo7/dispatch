import {
  ACCOUNT_SIZE,
  ExtensionType,
  getAccountLen,
  getAccountTypeOfMintType,
  getExtensionTypes,
  getMint,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import { type Connection, PublicKey } from '@solana/web3.js';

import type { SolanaCall } from '../../domain/call.js';
import { createdTokenAccount } from './instruction-codec.js';

/** `getMultipleAccountsInfo`'s per-call cap. */
const MAX_ACCOUNTS_PER_LOOKUP = 100;

/**
 * Rent for one recipient token account of `mint`: fixed for classic Token;
 * for Token-2022 (#41) sized by the account extensions the mint's own
 * extensions imply, plus ImmutableOwner, which the Associated Token program
 * always adds to a Token-2022 account. Shared by the Funding Check's
 * `networkCost` and a Multisig Sender's costs.
 */
export async function tokenAccountRent(
  connection: Pick<Connection, 'getAccountInfo' | 'getMinimumBalanceForRentExemption'>,
  mint: PublicKey,
  tokenProgram: PublicKey,
): Promise<number> {
  let size = ACCOUNT_SIZE;
  if (tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
    const { tlvData } = await getMint(connection as Connection, mint, 'confirmed', tokenProgram);
    const extensions = new Set(getExtensionTypes(tlvData).map(getAccountTypeOfMintType));
    extensions.delete(ExtensionType.Uninitialized); // mint-only extensions
    extensions.add(ExtensionType.ImmutableOwner);
    size = getAccountLen([...extensions]);
  }
  return connection.getMinimumBalanceForRentExemption(size);
}

/**
 * Rent for the recipient token accounts `calls` would create because they do
 * not exist yet. Over-asks rather than under-asks. `seen` records accounts
 * already priced, so one account two payments create is priced once.
 */
export async function missingTokenAccountRent(
  connection: Pick<
    Connection,
    'getAccountInfo' | 'getMinimumBalanceForRentExemption' | 'getMultipleAccountsInfo'
  >,
  calls: SolanaCall[],
  seen: Map<string, bigint> = new Map(),
): Promise<bigint> {
  const created = new Map<string, { mint: string; tokenProgram: string }>();
  for (const call of calls) {
    const account = createdTokenAccount(call);
    if (account && !seen.has(account.account)) created.set(account.account, account);
  }
  const keys = [...created.keys()];
  const rentByMint = new Map<string, bigint>();
  let total = 0n;
  for (let i = 0; i < keys.length; i += MAX_ACCOUNTS_PER_LOOKUP) {
    const batch = keys.slice(i, i + MAX_ACCOUNTS_PER_LOOKUP);
    const infos = await connection.getMultipleAccountsInfo(batch.map((k) => new PublicKey(k)));
    for (const [j, info] of infos.entries()) {
      const key = batch[j]!;
      seen.set(key, 0n);
      if (info) continue; // already exists: nothing to create
      const { mint, tokenProgram } = created.get(key)!;
      let rent = rentByMint.get(mint);
      if (rent === undefined) {
        rent = BigInt(
          await tokenAccountRent(connection, new PublicKey(mint), new PublicKey(tokenProgram)),
        );
        rentByMint.set(mint, rent);
      }
      total += rent;
    }
  }
  return total;
}
