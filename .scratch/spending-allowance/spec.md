Status: built; decisions in ADR-0069

# Spending allowance for a Multisig Sender

## In one page

**The idea.** Give the payout server an allowance, not the keys. The multisig's Approvers set a limit once, such as 5,000 USDC a day. Payments that fit go out straight away. A payment that doesn't fit waits for Approvers, as every payment does today.

**Why.** A Multisig Sender is safe but slow: people approve every Dispatch. A plain Sender is fast, but its key can spend everything it holds. Teams want routine payouts to be automatic and only large ones to wait.

**Who enforces the limit.** The chain does. Squads and Safe both already have spending limits, in contracts Dispatch did not write. Dispatch only uses the limit; it can't set, raise or refill it.

**What happens to a payment**

1. A Dispatch arrives for a Multisig Sender with the allowance turned on.
2. The engine reads what is left of the limit for each asset, less its own payments still in flight.
3. If the whole Dispatch fits, it is paid now, from the multisig's own balance.
4. If not, the whole Dispatch becomes a Proposal. Only a payment the Signer refuses, or a crash partway, leaves the rest of a Dispatch to approval.

**What a stolen engine key can take.** The allowance, once per period, until Approvers remove it. It is not a one-time loss: a daily limit refills every day, and a thief who strikes just before and just after a reset gets two periods' worth within minutes. A limit set to "one time" never refills.

**How the two chains differ**

| | Squads (Solana) | Safe (Base) |
|---|---|---|
| Limit | Per token, per day, week or month, or one time | Per token, resets after a chosen number of minutes (at most about 45 days), or never |
| Allowed recipients | Can be listed in the limit, enforced on-chain | Not in the limit. The Signer's `allowedRecipients` covers it, off-chain |
| Payments in one transaction | Several | One |
| Lifetime cap | None | 65,534 payments per token and key, then a new key is needed |

**Not in this version:** schedules, limits set from Dispatch, a limit in dollars across tokens, contract calls through the allowance.

**What Approvers must know.** A payment inside the limit skips the vote and any Squads time lock. On Squads the limit's list of spenders is separate from the multisig's members, so removing the engine's key from the multisig does not end its allowance: remove the limit too.

## User stories

1. As an operator, I want payments within a limit to go out without a vote, so that routine payouts don't wait for people.
2. As an operator, I want a payment over the limit to become a Proposal by itself, so that my application sends every payment the same way.
3. As an Approver, I want to set and remove the limit in the app I already use, so that the engine never decides its own limit.
4. As an operator, I want the Signer to refuse allowance payments unless its policy allows them, so that turning it on takes a change in two places.
5. As an operator, I want to limit who the allowance can pay, so that a stolen engine can't send it anywhere.
6. As a caller, I want to see whether a payment went through the allowance or a Proposal, and what is left of the allowance.
7. As an operator, I want nothing to change for a Multisig Sender without the allowance.

## Implementation decisions

See ADR-0069 for the reasons.

- **Off by default, per Sender.** `SOLANA_MULTISIG_ALLOWANCE` / `BASE_SAFE_ALLOWANCE`, and `allowance` in the senders file.
- **An optional part of the approval capability** (ADR-0054): `ApprovalCapability.allowance`. It reads what is left, and builds the transactions. The Coordinator decides the route.
- **The route is decided per Dispatch, in claim order, together with the Funding Check** (ADR-0068), so a Dispatch the Funding Check fails uses none of the allowance.
- **An allowance payment is an ordinary Transaction**, with no Proposal. Write-before-send (ADR-0041), expiry (ADR-0042), fee bumps (ADR-0037) and the taken-nonce resend (ADR-0064) apply unchanged. It is signed by the engine's key, not the Sender.
- **A limit that cannot be read means a Proposal**, never a failure and never a guess. So does a payment the simulation or the Signer refuses: nothing of it was sent.
- **Squads limits are found on the chain by default**: the app replaces a limit's account whenever it is edited, so a configured address goes stale. `SOLANA_MULTISIG_SPENDING_LIMITS` names them for an RPC that does not serve `getProgramAccounts`.
- **The Signer needs its own permission**, `allowSpendingLimit`, beside `allowedMultisig` or `allowedSafe`. With it, the Signer decodes each allowance payment and holds it to the amount caps and to `allowedRecipients`.

## Testing decisions

- **Offline:** routing (fits, doesn't fit, in flight, two assets, order within a batch, unreadable limit, crash and reclaim); both builders; the Signer policy, allowed and refused; startup and setup checks; wire format.
- **Live:** rows 15 (Squads) and 16 (Safe) of `scripts/flows`, through the API, the worker and a separate Signer: a Dispatch inside the limit lands with no vote, and one with an item over it waits as a whole.
