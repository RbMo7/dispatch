import { ComputeBudgetProgram, VersionedMessage } from '@solana/web3.js';
import { parseTransaction, toHex } from 'viem';

import type { Curve } from './backends/key-backend.js';

const LAMPORTS_PER_SIGNATURE = 5_000n;
/** What one transaction may use at most, and so what it may use when it names no limit. */
const MAX_COMPUTE_UNITS = 1_400_000n;
const MICRO_LAMPORTS = 1_000_000n;
const SET_COMPUTE_UNIT_LIMIT = 2;
const SET_COMPUTE_UNIT_PRICE = 3;

/**
 * ADR-0070: the most a transaction can cost its key in network fees, in wei
 * or lamports; undefined when the bytes do not say. On Base the L1 data fee
 * comes on top: it follows the transaction's size, which nobody can price up.
 */
export function maxNetworkFee(curve: Curve, unsigned: Uint8Array): bigint | undefined {
  try {
    if (curve === 'secp256k1') {
      const tx = parseTransaction(toHex(unsigned));
      const price = tx.maxFeePerGas ?? tx.gasPrice;
      return tx.gas === undefined || price === undefined ? undefined : tx.gas * price;
    }
    const message = VersionedMessage.deserialize(unsigned);
    const computeBudget = ComputeBudgetProgram.programId.toBase58();
    let units: bigint | undefined;
    let price = 0n;
    for (const { programIdIndex, data } of message.compiledInstructions) {
      if (message.staticAccountKeys[programIdIndex]?.toBase58() !== computeBudget) continue;
      const bytes = Buffer.from(data);
      if (bytes[0] === SET_COMPUTE_UNIT_LIMIT) units = BigInt(bytes.readUInt32LE(1));
      if (bytes[0] === SET_COMPUTE_UNIT_PRICE) price = bytes.readBigUInt64LE(1);
    }
    const priority = price * (units ?? MAX_COMPUTE_UNITS);
    return (
      LAMPORTS_PER_SIGNATURE * BigInt(message.header.numRequiredSignatures) +
      (priority + MICRO_LAMPORTS - 1n) / MICRO_LAMPORTS
    );
  } catch {
    return undefined;
  }
}
