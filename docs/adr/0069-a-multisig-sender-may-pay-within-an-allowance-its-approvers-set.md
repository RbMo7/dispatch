# A Multisig Sender may pay within an allowance its Approvers set

Accepted 2026-12-23. Amends ADR-0049 (the engine can only propose and execute), ADR-0051 (the same for a Safe's executor), ADR-0054 (what the approval capability holds) and ADR-0055 (what the Signer reports). Spec: `.scratch/spending-allowance/spec.md`.

A Multisig Sender needs votes for every Dispatch, however small. A plain Sender needs none, and its key can spend everything it holds. Teams want routine payouts to go out by themselves and only the large ones to wait. Squads v4 and Safe each already have a spending limit: an amount per token and period that a multisig's own Approvers grant to one key, enforced by a contract Dispatch did not write. The engine can use that instead of keeping a limit of its own.

## Decision

- **The Approvers set the limit and the chain enforces it.** The engine reads it and pays within it: `spendingLimitUse` on Squads, `executeAllowanceTransfer` on Safe's AllowanceModule. It has no route or setting that creates, raises or refills one. On a proposal ADR-0049 still holds in full: the engine never approves.
- **Off unless it is turned on twice.** `SOLANA_MULTISIG_ALLOWANCE` or `BASE_SAFE_ALLOWANCE` (`allowance` in the senders file) on the engine, and `allowSpendingLimit` in the key's Signer policy. The worker refuses to start with the first and not the second.
- **A whole Dispatch, or none of it.** The route is decided per Dispatch, in claim order, together with the Funding Check (ADR-0068), so a Dispatch the Funding Check fails uses none of the allowance. A Dispatch that fits is paid now. One that does not fit becomes Proposals, exactly as before. Only a payment stopped after the route was chosen can split a Dispatch: the Signer refuses one of its transactions, or the worker crashes partway, and what was not sent no longer fits.
- **What is left is the chain's number less our own payments in flight.** The chain has not counted those yet. Where it is unclear which limit one used, it counts against each it could have used, so the engine can only under-count.
- **Anything short of certainty means a Proposal.** A limit that cannot be read, a payment the chain's simulation refuses and a payment the Signer refuses were never sent, so their Calls go to approval instead of failing.
- **An allowance payment is an ordinary Transaction** signed by the engine's key, with no Proposal. Write-before-send, expiry, fee bumps and the taken-nonce resend (ADR-0041, ADR-0042, ADR-0037, ADR-0064) apply unchanged. An expired one is built again only if it still fits, and fails otherwise: by then it is known to be unpaid.
- **`ApprovalCapability.allowance` is optional**, as approval itself is on a Chain Handler (ADR-0054). It reads the limits, says what a Call would draw, prepares the transactions and prices them. The Coordinator decides the route.
- **The Signer reads these payments.** Nobody votes on them, so unlike a proposal's nested payments the Signer decodes each one: this multisig, this key's own limit, the per-transaction amount caps, and `allowedRecipients` when the policy names some. It reports `allowSpendingLimit` and `allowedRecipients` with its other pins, so the engine never plans a payment the Signer would refuse.
- **Squads limits are looked up on the chain, or named.** Editing a limit in Squads replaces its account, so a lookup is the default. It needs `getProgramAccounts`, which some RPC providers refuse, so `SOLANA_MULTISIG_SPENDING_LIMITS` can name them.

## Considered and rejected

- **A limit kept by the engine or the Signer.** A compromised engine would ignore its own, and a cap across transactions needs state in the Signer (ADR-0046). The chain has both the state and the authority.
- **Paying part of a Dispatch from the allowance and proposing the rest.** An Approver could no longer check a Proposal against the caller's own record (ADR-0054), and which payments went first would depend on their order.
- **On by default when a limit exists.** Approvers can create one for another purpose. An upgrade must not start skipping votes.

## Consequences

- A stolen engine key, or a compromised engine, can now take money without a vote: what is left of the allowance, and again after each refill until the Approvers remove it. Before this, ADR-0049 let it take nothing.
- A payment inside the limit skips a Squads time lock as well as the vote.
- On Squads the limit's list of spenders is separate from the multisig's members. Removing the engine's key from the multisig does not end its allowance; removing the limit does.
- Safe's module has no list of recipients and pays one recipient per transaction. The recipients can be limited only by the Signer, off the chain.
- Two workers can each believe the last of a limit is theirs. The chain refuses the second payment and it fails unpaid.
- The one-vote-per-Proposal cost of many small Dispatches (ADR-0054) goes away for those that fit.
