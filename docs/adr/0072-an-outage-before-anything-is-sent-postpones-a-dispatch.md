# An outage before anything is sent postpones a Dispatch instead of failing it

Accepted 2026-12-27. Amends ADR-0024 and ADR-0068 (a balance that cannot be read) and ADR-0056 (a Dispatch waiting to be tried again can be cancelled).

When the RPC or the Signer did not answer while the worker was preparing a payment, the item failed with `RPC_UNAVAILABLE` or `SIGNER_UNREACHABLE`. Nothing had been sent, so failing was safe, but one rate-limited request or one Signer restart failed every payment claimed in those seconds. Each caller then had to send them again under a new `Idempotency-Key`, by hand or in code, for a problem that was over a minute later.

## Decision

- **Wait it out.** When the Funding Check, `prepare` or `sign` answers `RPC_UNAVAILABLE` or `SIGNER_UNREACHABLE`, the Dispatch goes back in the queue and is claimed again later. Only these two codes: every other one is an answer, and asking again would get the same one.
- **For an hour.** Counted from the first claim. After that the items fail with the same code as before, so a caller always gets an outcome. The first retry is 15 seconds later, then each wait is as long as the outage has lasted so far, up to 5 minutes.
- **Only what was never sent.** `requeueUnsent` puts a Dispatch back only when it has no Transaction row, and nothing is sent without a row (ADR-0041), so this cannot pay twice. When some of its items were sent, the Dispatch stays claimed, and the stale-claim path resumes the rest.
- **Queued again means queued.** Its status reads `queued`, and it can be cancelled (ADR-0056). Its `claimedAt` holds the earliest time it may be claimed again; `firstClaimedAt` never changes.
- **A retried Dispatch is prepared on its own.** One call whose preparation always times out would otherwise postpone every Dispatch claimed with it, each time.
- **An allowance payment still goes to the Approvers** when the Signer does not sign it (ADR-0069).

## Considered options

- **Retry inside the call.** Rejected: it holds the Sender's loop, and with it every other payment, for as long as the outage lasts.
- **Retry for ever.** Rejected: a Signer URL with a typo would leave payments `queued` with nobody told. An hour covers a restart, a deploy and most provider incidents.
- **A new status.** Rejected: `queued` already means "stored, nothing sent, wait or cancel", and a new one would break every client that lists them.

## Consequences

- A short outage delays payments instead of failing them. A payment can go out up to an hour after it was submitted, at that time's fees.
- A misconfigured Signer or RPC now takes an hour to fail its first payments. The worker logs each retry with its reason, and the setup checks report the cause within five minutes (ADR-0067).
- Payments can go out in a different order from submission.
