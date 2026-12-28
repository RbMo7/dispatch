# Dispatch Engine

An open-source, self-hosted execution engine for blockchain transactions. It takes a transaction — whether it builds it itself or receives it already signed by someone else's wallet — and handles the mechanical, error-prone part of getting it onto a chain reliably: nonce sequencing, batching, delivery retries, and confirmation tracking, so the application built on top of it never has to.

## Language

**Managed Dispatch**:
A dispatch where the engine itself builds the unsigned transaction, owns nonce assignment, and asks a Signer to sign it. This is the shape for a batch disbursement, or a backend/contract that needs many transactions sent reliably from a wallet its operator controls.
_Avoid_: Dispatch (ambiguous with Relay Dispatch — always say which mode)

**Relay Dispatch**:
A dispatch where the caller supplies an already fully-signed transaction from any wallet. The engine never builds it and never assigns its nonce — it only broadcasts, retries delivery of the same signed bytes, and tracks confirmation. This is the shape for an application whose own end users bring their own wallets (e.g. a DEX). A Relay Dispatch transaction that gets stuck cannot be fee-bumped by the engine — only the original signer can produce a valid replacement.
_Avoid_: Passthrough Dispatch, Proxy Dispatch

**Signer**:
A separate process, reachable only over a small network contract, that holds a wallet's private key and turns unsigned transaction bytes into a signature on request. The engine itself never imports a signing SDK and never holds key material — it only calls out to whichever Signer its operator configured. One Signer may hold keys for more than one Sender.
_Avoid_: SigningProvider (an earlier, in-process/library-coupled shape — deliberately not this), Custodian, Wallet

**Sender**:
The wallet a Managed Dispatch's transaction is signed and paid from — the address whose Signer the engine calls, and whose nonce it owns. Never the recipient's wallet; a recipient only ever needs a public address, no Signer involved. A chain may have several Senders (ADR-0060), named in the senders file, each with its own key, mode (plain, Squads or Safe), balances and nonces; a Managed Dispatch names the one it pays from, or pays from the chain's default. A Dispatch records the Sender's address, its identity; the name is a label from configuration. The Sender is the unit of execution: claims, the Funding Check, nonces, bundling, Proposals and send concurrency are all per Sender, so one Sender's stuck transaction or open Proposal never delays another. Without a senders file, each chain has one Sender, named `default`, described by the per-chain variables.
_Avoid_: Wallet (ambiguous — always say Sender or Recipient)

**Call**:
The primitive a Chain Handler actually consumes for one line item of a Managed Dispatch: a destination plus opaque, caller-supplied data — `{to, data, value}` on EVM, `{programId, accounts, data}` on Solana — that the engine submits without needing to understand its semantics. Anything beyond a plain transfer, including a beneficiary's own application-defined contract call, is a Call the caller already encoded themselves (they own the ABI/IDL, not the engine).
_Avoid_: Transaction (that's the broadcast unit a Call becomes, not the request shape), Instruction (Solana-specific; a Call generalizes across chains)

**Payment**:
The convenience shape for a plain asset transfer — `recipient`/`asset`/`amount` — that the API layer translates into a Call (a native transfer or a known token-transfer encoding) before it ever reaches a Chain Handler. Every Payment is a Call; not every Call is a Payment.

**Idempotency Key**:
A client-supplied string, required on every Dispatch and every Purchase, that makes creating one a create-once operation: the same request sent again with its key returns the original rather than creating a new one, and a different request with that key is refused (`IDEMPOTENCY_KEY_REUSED`). Scoped globally, not per-tenant (there is no tenant dimension here).

**Funding Check**:
A pre-flight check the Coordinator runs before forming an Execution Plan for a claimed batch: takes the claimed Dispatches oldest first, keeps a running total per payer and asset, and admits each Dispatch whose needs still fit the real balance (via the Chain Handler's `getBalance`, read once per batch). A Dispatch that does not fit fails whole, every item with a structured `INSUFFICIENT_FUNDS` error naming exactly which asset and how much more is needed, and the check goes on to the next Dispatch, so one oversized Dispatch never fails the others claimed with it (ADR-0068) — never discovered one `Call` at a time. Runs in the Coordinator's claim step, never on the `POST /v1/dispatch` ingest path. Each amount is checked against whoever actually pays it: the Sender, except for a Bulk Call's ERC-20 items, which spend the aggregator's own balance (ADR-0038). What sending costs beyond the payments (fees, and on Solana rent for new token accounts) is added to each Dispatch's native requirement, estimated for that Dispatch's Calls (ADR-0043, ADR-0068).
_Avoid_: Prefunded/Reactive Funding Mode (an old-repo distinction not carried over — this is the single, simpler check; an auto-resume-once-funded mode would be a later addition on top of it, not a redesign)

**Chain Handler**:
The chain-specific plugin (one per Chain — `base`, `solana`, …) responsible for building an unsigned transaction, broadcasting a signed one, and checking a transaction's status. A Chain Handler never itself calls a Signer or holds key material — that boundary belongs to the engine core, not the plugin.
_Avoid_: Chain Executor, Adapter

**Chain**:
One Chain Handler implementation per Chain. A Chain is the unit that actually needs its own fee-computation, signing-envelope, and confirmation logic — not every distinguishable network gets one. Within a Chain, which network an operator talks to (devnet vs. mainnet-beta, Base mainnet vs. Base Sepolia) is a deployment config detail (RPC URL, chain ID, mint/contract addresses) passed into that one Chain Handler, never a separate type-level identity — there is no multi-tenancy or per-network wallet-provisioning rule here that would require one (ADR-0017). But two networks that only *share a virtual machine and wire format* while differing in fee model and confirmation semantics are not one Chain: `base` (an OP-Stack L2, with its own L1 data fee and sequencer-driven confirmation model) and Ethereum L1 are separate Chains, not `evm`-family config variants of each other (ADR-0035) — `solana` remains the only other Chain so far.
_Avoid_: Network, Environment, Tier, Sandbox/Live (config values within a Chain, not concepts the engine's own code branches on), `evm` (not a Chain here — there is no single EVM-family Chain Handler; `base` and any future Ethereum-L1 handler are each their own Chain)

**Sender Pool** (roadmap — not yet built):
A group of Senders on one chain that a large Managed Dispatch is spread across automatically, each with its own nonce sequence, inspired by Stellar SDP's channel accounts. The purpose is fault isolation, not raw throughput: a transaction stuck in one Sender's sequence blocks only that Sender's share, not the whole batch. Deferred (ADR-0016). Named Senders (ADR-0060) are different: a caller chooses one per Dispatch, and nothing is spread. A pool could later be built as a group of named Senders.
_Avoid_: Named Senders (a per-Dispatch choice, not a pool), Channel accounts

**Approver**:
One member of a multisig wallet whose vote counts toward its threshold. A human holding their own key, outside the engine and outside any Signer — the engine never holds a key that can approve, so no single host can reach a threshold alone. On each Proposal, an Approver's decision is approved, rejected or still pending, as read from the chain.
_Avoid_: Signer (that is the key-holding service, not a multisig member), Cosigner, Owner

**Treasury**:
A multisig wallet that funds a Sender but is never itself one: the engine never builds a transaction from it. The Sender stays an ordinary single-Signer wallet, and its Approvers move money from the Treasury to it. A shortfall surfaces as `INSUFFICIENT_FUNDS` (Funding Check), which names the exact top-up amount.
_Avoid_: Vault (a chain-specific object a Treasury may be built on), Reserve

**Proposal**:
One multisig transaction the engine proposes for Approvers to decide on, holding Calls from exactly one Dispatch, so an Approver can check it against that caller's own record. A large Dispatch splits into several Proposals, and a Safe holds one open Proposal at a time (ADR-0051, ADR-0054). It is written down before it is sent, and ends executed, rejected, or timed out (ADR-0053).
_Avoid_: Bundle (a Proposal is the multisig's unit; a bundle is how Calls are grouped into one), Request

**Multisig Sender**:
A Sender whose address is a multisig wallet, so its Managed Dispatch transactions are only executed once enough Approvers have approved. The engine proposes them and executes them after approval, but never approves. A multisig cannot sign for itself, so the engine acts through its own key, which pays fees and owns the nonce, and which is never an Approver. Opt-in per Sender; a Treasury and a Multisig Sender are independent choices, and either, both or neither may apply to a deployment. With an Allowance turned on, a Dispatch that fits it is paid without a Proposal.
_Avoid_: Approval Sender, Multisig Wallet (ambiguous with a Treasury)

**Allowance**:
What a Multisig Sender's Approvers let the engine's own key pay without a vote: one or more limits, each an amount of one asset per period, created in the multisig and enforced by the chain. The engine reads it and never sets it. A Dispatch is paid from the Allowance whole, or becomes Proposals whole. Off unless turned on in the engine's settings and in the Signer's policy (ADR-0069).
_Avoid_: Spending Limit (one limit on the chain, of which an Allowance may have several), Budget, Quota

**Signed Payment List**:
The Payments a caller's own system asked for, signed with a key neither the engine nor the Signer holds. One list becomes one Managed Dispatch, and its id is the Idempotency Key. A Signer key whose policy requires one pays only what a list says, once per id, so a compromised engine cannot pay anyone else (ADR-0070).
_Avoid_: Voucher, Intent, Payment File, Authorization

**Purchase**:
One x402 payment. The Signer signs it, the seller's facilitator sends it, and the engine only tracks it. Never a Dispatch: the engine sends nothing. It is `queued`, then `signed` while the seller can take the money, and ends `settled`, `expired` or `failed` (ADR-0071).
_Avoid_: x402 Dispatch, Order, Authorization

**Signed Seller List**:
The sellers a caller's own system lets a Sender buy from, each with a cap per payment and in total, signed with a key neither the engine nor the Signer holds. Unlike a Signed Payment List it names who may be paid, not each payment, because the price is only known when the seller answers (ADR-0071).
_Avoid_: Allowance (a multisig's, on the chain), Budget, Mandate

**Transaction**:
One broadcastable, chain-native unit with its own hash/signature. Always written down, hash included, *before* it is sent (ADR-0041), so a crash or an ambiguous send can never lose track of one that may land. Its status is `PENDING`, `CONFIRMED`, `FAILED` or `ABANDONED`, or, for a Multisig Sender's Call, `UNPROPOSED` (claimed, in no Proposal yet) or `AWAITING_APPROVAL` (inside a Proposal), which hold no hash until the Proposal is executed (ADR-0054). A fee-bumped Call also has `REPLACED` versions (superseded, still watched) and `DROPPED` ones (another version settled the Call, or the version provably can never land: a Solana Call resubmitted after its blockhash expired, ADR-0042, or a Base Call sent again after another sender took its nonce, ADR-0064). Those two are never a Call's reported status.

**Attempt**:
One broadcast/confirmation-check of a Transaction's exact signed bytes. Resubmitting identical bytes (e.g. after an RPC timeout, or a Stuck Transaction's rebroadcast) is a new Attempt of the same Transaction, recorded even when the node answers "already known". Anything that changes the signed bytes (a fee-bump replacement, a refreshed Solana blockhash) is a new Transaction, not a new Attempt of the old one.

**Retry Policy**:
The setting, defaulting off and configurable per Managed Dispatch request (with a global operator default), controlling whether the engine may fee-bump a Stuck Transaction: build a new Transaction at the same nonce with both fees raised, up to a capped number of attempts (ADR-0037). Off means nothing about a Dispatch can cost more than what was originally authorized unless the caller explicitly opts in; a stuck transaction is then only rebroadcast, never repriced. Meaningless for Relay Dispatch, where the engine holds no key.
_Avoid_: Fee Bump (the mechanism the policy turns on, not the policy itself), Auto-retry

**ABANDONED**:
The terminal status for a transaction the engine has stopped actively tracking without a definitive on-chain outcome — e.g. an EVM transaction that never confirmed within its timeout while Retry Policy is off, or a multisig proposal nobody decided on by its deadline (ADR-0053). Distinct from `FAILED`, which means the chain itself rejected or reverted the transaction: an `ABANDONED` transaction may still land later, so the engine keeps a low-frequency background check running for it, for a bounded window, and reports if it does. With Retry Policy on, abandonment waits only while the transaction can still be fee-bumped.
_Avoid_: FAILED (reserved for a definitive on-chain outcome only), CANCELLED (an operator's action — see **Cancelled**; nothing stopped an abandoned transaction)

**Cancelled**:
The terminal status of a Dispatch that a client or an operator withdrew before the engine claimed it, so nothing was ever signed, proposed or sent (ADR-0056). Only a Dispatch can be cancelled, never a single item, and never once claimed, unless an outage put it back in the queue with nothing sent (ADR-0072): a signed transaction cannot be safely unsent, and an open Proposal is the Approvers' to reject.
_Avoid_: Abandoned (nobody acted), Failed (the chain refused it), Revoked

**Bulk Call**:
An EVM Managed Dispatch batching mode, opt-in per request, where multiple payments are encoded as one call against a caller-supplied aggregator contract instead of one transaction per payment. The engine only knows how to encode against a documented interface (Multicall3's `aggregate3Value`) — it never deploys or owns the contract itself (ADR-0038). By default a bundle lands whole or fails whole (`allowFailure: false`); per-item success and failure is opt-in and needs a tracing RPC. ERC-20 items spend the aggregator's own balance, so they're refused through the canonical, permissionless Multicall3. The default batching mode, without Bulk Call, is one transaction per payment, sent sequentially under the Sender's nonce.
_Avoid_: Multicall (that's the caller's contract pattern, not the engine's concept), Batch Transaction

**Stuck Transaction**:
A `PENDING` EVM transaction still unconfirmed a configured time (`stuckAfterMs`, 60s on Base) after its latest send (ADR-0037). Stuck handling rebroadcasts its identical bytes, or fee-bumps it when Retry Policy allows. Only chains that opt in get stuck handling. Solana has none: `broadcast` resends the identical bytes while the blockhash is valid, and once it has provably expired the Coordinator resubmits the Calls as a new Transaction (ADR-0042, ADR-0045).
_Avoid_: Dropped (a mempool eviction is one possible cause, not the state), Failed

**Flag Rule**:
An operator-set condition on one chain, optionally scoped to one Sender, that a Managed Dispatch is checked against when it is submitted: an item or a Dispatch total over a limit, a first-time or non-allowlisted recipient, a `call` to an unlisted contract, or a rolling daily volume over a limit. A Dispatch that matches one is Held. A mistake-catcher, not a security control: it lives in the engine's own database, so the hard limits stay in the Signer's policy (ADR-0046, ADR-0058). Never applies to Relay Dispatch.
_Avoid_: Policy (that's the Signer's), Rule (ambiguous), Compliance check

**Held**:
The status of a whole Managed Dispatch that matched a Flag Rule when it was submitted: stored but never claimed, so nothing is signed or proposed, until it is released or cancelled. A hold has no deadline (ADR-0058).
_Avoid_: Flagged (describes why, not the state), Paused, Pending review

**Release**:
An operator's decision to let a Held Dispatch go ahead, recorded with a reason; it becomes `queued` and runs as if it had never been held. Needs the Operator Token, never the API token a client submits with (ADR-0057).
_Avoid_: Approve (that's an Approver's vote on a Proposal), Unflag

**Operator Token**:
The second, optional bearer token, for whoever reviews holds. It can do everything the API token can, and also release a Held Dispatch, change Flag Rules and Known Assets, and read Rejected Requests and Operator Actions. The API token is the one clients submit with. Both are shared secrets, not identities (ADR-0057).
_Avoid_: Admin token, Operator account, API key (the client's token)

**Operator Action**:
A recorded cancel, release, Flag Rule change or Known Asset change: when it happened, which kind of token made it, and the reason given. The console lists them as Activity.
_Avoid_: Audit log (that's the Signer's record of signing requests), Event

**Known Asset**:
An asset a chain's Senders can pay in: the chain's native coin, or a token identified by its mint or contract, with its symbol, name and decimals. Kept in a registry: the `*_KNOWN_TOKENS` settings seed read-only entries, and operators add tokens from the console, whose name, symbol and decimals are read from the chain, never typed in (ADR-0061). A Known Asset is disabled, never deleted. A payment in any other asset is refused with `UNKNOWN_ASSET`.
_Avoid_: Token (ambiguous with an API token), Custom asset

**Effects**:
What a confirmed Transaction changed on chain, as the chain reports it: tokens and native value moved, the fee paid, and the events or log messages it produced. Recorded once at confirmation and decoded when read, so they describe what happened, never what a Call was meant to do (ADR-0063).
_Avoid_: Result, Outcome (that's a Call's status), Simulation

**Known Contract**:
A contract (Base) or program (Solana) an operator registered with its ABI or Anchor IDL and a label, so the engine can name the function, arguments and events of a Call to it. Decoding happens when a Dispatch is read, so a registration also explains Calls sent before it. An address has at most one enabled registration; a wrong one is disabled, never deleted or edited, and a new one added. Standard contracts and programs are decoded by built-in decoders without one (ADR-0063).
_Avoid_: ABI (that's what a Known Contract holds), Verified contract

**Setup Check**:
One check of an engine's setup (configuration, database, chain, Signer, Sender, multisig or console) that passes, warns or fails, with a fix for anything but a pass. The same checks run in `doctor`, in the worker, and behind the console's Setup page. A failing one is reported, never a reason to stop the engine (ADR-0067).
_Avoid_: Startup check (a refusal to start, which only an unsafe state causes), Health check

**Rejected Request**:
A `POST /v1/dispatch` the engine refused before storing anything, kept for 30 days so an operator can see and fix what a client is getting wrong (ADR-0062). Never a Dispatch, and never has a status.
_Avoid_: Failed Dispatch (it never existed)

**Durable Nonce Execution**:
An opt-in Solana submission mode using a durable nonce account instead of a recent blockhash, for a Sender that needs offline/async signing or hits blockhash-expiry problems at very high volume. The default Solana mode is a recent blockhash, with resubmission after provable expiry (ADR-0042). Deferred (ADR-0048): without expiry, safe resubmission would first have to cancel the original by advancing the nonce, and no Sender needs the mode yet.
_Avoid_: Nonce Account (the on-chain object the mode depends on, not the mode itself)
