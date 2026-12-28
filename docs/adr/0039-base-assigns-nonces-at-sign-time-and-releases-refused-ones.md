# Base assigns nonces at sign time, and releases one whose send was refused

Amended by ADR-0064 (a "nonce too low" answer for a transaction that never landed is sent again). Amended 2026-12-27: any unsent nonce can be handed back, and the nonce of a transaction the network dropped is used again.

Issues #2 and #3 assigned every nonce in `prepare`, up front, and the Coordinator then signed and broadcast each transaction in turn. Any failure after `prepare` leaked a nonce:

- the rest of the batch failing in `prepare` itself (e.g. an RPC outage on item 3);
- `sign` failing (e.g. the Signer is unreachable);
- the node refusing the broadcast.

Nothing was ever sent at the leaked nonce, so every later transaction from the Sender, in that batch and every later one, went out at a nonce that could never be mined, then sat until stuck handling and abandonment. One refused payment could stall the Sender (#24).

Now `prepare` leaves the nonce empty, and `sign` assigns it at the last moment. The counter takes back any nonce it assigned that was never sent (`NonceCounter.release`), and hands out the lowest one it holds before a new one:

- **`sign` fails:** the nonce is handed back straight away.
- **`broadcast` is refused definitively:** the node answered no and pooled nothing at the nonce (`error-mapping.ts` `isDefinitiveRefusal`), so the nonce is handed back too. It **never** counts as definitive when the answer is "already known", or anything "underpriced" or "replacement": those mean a transaction is already pooled at this nonce (for example one left over from before a restart, since the counter is seeded from the confirmed count), and reusing the nonce could replace a different Call's transaction. The release only applies to this handler's own Sender, and to a nonce it assigned and hasn't sent before, so a rebroadcast of a transaction already in a mempool can never release its nonce.
- **High-s signatures are normalized:** `sign` converts a Signer's high-s signature (common from cloud KMS) to its equally valid low-s twin. Otherwise every node would refuse the bytes (EIP-2).

A fee-bump replacement still carries its stuck predecessor's nonce explicitly.

A nonce also goes back when its transaction cannot be written down (`discard`): nothing is sent without a row (ADR-0041), so the node never saw it.

## A transaction the network drops

A node can forget a transaction it accepted: a full mempool, a restart, a fee under a new floor. While the engine still tracks it, rebroadcasting covers that. Once it is abandoned nothing sends it any more, the chain waits at its nonce for ever, and every later payment from the Sender waits behind it. Until 2026-12-27 only a restart cleared that.

Now the worker compares the chain's next nonce with the counter. When the chain has waited at the same nonce for 60 seconds, every nonce from there up is handed back if no in-flight transaction holds it, it is not about to be sent, and the node no longer knows the last transaction sent at it (`eth_getTransactionByHash`). The next payments fill the gaps, lowest first.

This cannot pay twice. If the dropped transaction lands after all, the payment sent at its nonce is refused as "nonce too low" and sent again at a fresh one (ADR-0064), and the re-watch reports the dropped one as confirmed.

Without a nonce in the unsigned bytes, two identical payments would encode identically, and the Coordinator groups identical bytes as one bundle. So every prepared transaction carries a unique `preparedId`, which one Bulk chunk's members share.

## Consequences

- **Ambiguous failures still leave a gap.** A broadcast that times out or loses its connection releases nothing: the transaction may have reached the node, and reusing its nonce could replace a real payment. It is resolved by rebroadcasting (ADR-0041), or as a dropped transaction above.
- **Scope.** This lives entirely inside `BaseChainHandler`: no Coordinator or interface change, and no extra cost (ADR-0003). The alternative of filling a gap with a zero-value self-transfer would cost gas, so a gap waits for the next payment: with none to send, nothing is waiting behind it that the engine still tracks.
- **Concurrency.** The counter and its gaps are in one process's memory, so two workers on one Sender would assign the same nonces. Only one worker runs per database (ADR-0041).
