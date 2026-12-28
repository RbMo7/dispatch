# A client-supplied Idempotency Key is required on every Dispatch

Amended 2026-12-27: a key used for a different request is refused.

A client retrying `POST /v1/dispatch` after a timeout, not knowing whether the first attempt landed, is exactly the double-dispatch hazard the project's own edge-case research named as one of its hardest problems. A required `Idempotency-Key` header makes creating a Dispatch a create-once operation: resubmitting the same key returns the original Dispatch rather than creating a second one. Scoped globally, not per-tenant — there is no tenant dimension in this project (ADR-0022's single-API-key model).

## Consequences

Per-`Call` client reference IDs (Fireblocks'/Circle's finer-grained pattern, for deduplicating within a batch) are not built now — only add that if a real need for partial-batch dedup shows up.

## Amendment (2026-12-27): the request is compared

The key used to be the whole match: a second request with a used key got `202` and the first Dispatch, whatever it asked for. A caller that reused a key by mistake was told its payment was accepted, and it was never made.

- **A different request with a used key is a `409`, `IDEMPOTENCY_KEY_REUSED`**, naming the Dispatch the key already created. Nothing is stored. The same request still gets its Dispatch and `202`.
- **What is compared is what would be paid:** chain, items in order, Bulk Call settings, a signed list's payments, a Relay Dispatch's signed bytes. The comparison is with the stored Dispatch, so there is no fingerprint column and it holds for Dispatches created before this.
- **When in doubt it is a repeat.** `sender` and `retryPolicy` are compared only when the request states them, because the operator can change either default between two attempts. A signed list signed again with the same payments is a repeat too, although its times differ. Refusing a true repeat is the dangerous mistake: the caller may send the payment again under a new key.
- **The key is looked up before the request is validated**, so a repeat gets its Dispatch even if its list expired or its asset was disabled since.
- **Managed and Relay Dispatches keep separate keys** (ADR-0031). One key can still name one of each.
- **Purchases follow the same rule** (ADR-0071), with keys of their own.
