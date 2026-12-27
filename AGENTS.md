## Before doing anything else

Read `CONTEXT.md` and `docs/adr/` at the repo root — every naming/architecture decision made so far is recorded there, not in chat history. Don't re-derive or re-litigate a decision that's already an ADR; if you think one is wrong, say so and propose a new ADR rather than silently deviating.

## Agent skills

### Issue tracker

Specs stay local, tickets live on GitHub. Each feature is `.scratch/<feature-slug>/spec.md` (the feature-level design record — problem, solution, user stories, decisions); its execution tickets are **GitHub Issues** on `RbMo7/dispatch`, the source of truth for ticket state. See `docs/agents/issue-tracker.md`. (The older `.scratch/*/issues/NN-*.md` files are stale snapshots — don't read ticket state from them.)

### Issue status labels

Every open issue carries exactly one status label in plain words: `needs-triage`, `ready-to-go`, `blocked`, `in-progress`, `in-review`, `waiting`, `wont-do`. Swap it whenever the issue's state changes. Never use `ready-for-agent` or `ready-for-human`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`CONTEXT.md` + `docs/adr/` at repo root). See `docs/agents/domain.md`.

## Review cadence

- **`core-engine-scaffold`**: one issue at a time. Implement issue `NN`, stop, and let it be reviewed before starting `NN+1` — this is the foundation everything else plugs into, so mistakes here are the most expensive to leave uncaught.
- **Chain-specific work** (`solana-chain-handler` and every chain after it): work through a whole feature's `spec.md` — all its issues — in one pass, then report back. No per-issue check-in required once the scaffold itself is settled and proven.
- **Branches, commits and PRs**: work goes on a branch and a PR into `main`, never straight to `main`. Update the docs in the same PR as the code. Commit messages and PR bodies carry no agent attribution lines (no `Co-Authored-By`, no "Generated with").
- **No agent trails**: nothing committed, pushed or posted names an AI agent or tool as an author: commit messages, PR titles and bodies, issue comments, code comments, docs, and file names. Agent working files (decision trails, plans, scratch notes, review reports, screenshots) stay outside the repo or in an ignored path, never in a commit.

## Where things stand

As of 2026-12-25.

- `old-docs/` is a frozen snapshot from the prior product this repo diverged from. Reference only, never current.
- **Wire format and docs.** `docs/openapi.yaml` pins the `/v1` wire format, and `src/api/openapi.contract.test.ts` drives the real routes through its examples, so a route that drifts from it, or a `/v1` route it lacks, fails CI (ADR-0066). Older ADRs that cite `docs/api.md` mean `docs/openapi.yaml`. The docs site (`docs/`, rendered by `web/`) is written for a developer: Get started, Guides, the REST API reference built from `docs/openapi.yaml`, and Self-hosting. ADRs and `CONTEXT.md` stay in the repo but are not on the site, and the docs build fails on an `ADR-NNNN` reference, an em or en dash, or a filler word in a page. `docs/self-hosting/mainnet.md` is the mainnet checklist.
- **Testing.** `pnpm test:offline` (unit + fake-store Coordinator + real-Postgres tiers, ADR-0034, ADR-0047) is what CI runs (`.github/workflows/ci.yml`), along with `web/`'s own tests and build. The live-chain tier, every test importing `test-support/*-fixtures`, runs only locally via `pnpm test`, since it spends testnet funds (ADR-0013); the Base and Solana volume runs also need `RUN_BASE_VOLUME=1` / `RUN_SOLANA_VOLUME=1` (ADR-0040), and the multisig runs `RUN_SQUADS=1` / `RUN_SAFE=1`. `scripts/flows/` (see its README) starts a local engine, drives each flow in `.scratch/flow-coverage/spec.md` against devnet and Base Sepolia, and screenshots the console; it is local only too. Live RPC URLs come from a gitignored `.env` (loaded by the test runner and by `src/config.ts`). If the default Postgres port is taken on your machine, pass `DATABASE_URL=postgres://dispatch:dispatch@localhost:<port>/dispatch` to `pnpm test:offline`.

### On `main` (through PR #181)

The chain engine, through PR #108:


- `core-engine-scaffold`, `solana-chain-handler` (the first real chain), `relay-dispatch`, and `base-chain-handler` (the second real chain, #1 to #15 plus #20, #21 and #24), proven end to end against devnet and real Base Sepolia: fee-bump (ADR-0037), Bulk Call (ADR-0038), nonce gaps (ADR-0039), the opt-in volume run (ADR-0040), write-before-send (ADR-0041). `demo/base/` holds three Base Sepolia end-to-end demos.
- `solana-landing` (PR #35) and `solana-hardening` (PR #45): Solana expiry resubmitted by the Coordinator (ADR-0042) and proven by block height with a lag margin (ADR-0045), the Funding Check counting fees and rent (ADR-0043), concurrent sends (ADR-0044), Token-2022, priority fees, size-aware bundling, v0 Relay Dispatch, and the mainnet-readiness review's fixes.
- `production-signer` (ADR-0046): the Signer (`signer/`) gets the whole transaction, bearer auth (`SIGNER_AUTH_TOKEN` on both sides), per-address policy, an audit log on stdout, and `privy` and `aws-kms` backends; `keyfile` is dev only. The engine verifies every signature and maps policy refusals to `SIGNER_REFUSED`.
- `multisig-and-local-signer` and `safe-multisig-base` (ADR-0049 to ADR-0054): a Treasury, or a Multisig Sender whose transfers the engine proposes and executes and Approvers approve in the Squads or Safe app; a `local` encrypted-keystore Signer backend; and the independent verifier CLI (`verifier/`). Proven against devnet and Base Sepolia.
- The Signer pin check (ADR-0055): the engine refuses to start for a Multisig Sender whose key is unpinned, pinned elsewhere, or on a Signer too old to say.
- Nothing has run on mainnet.

### The console, Flag Rules, setup tooling and named Senders (PR #158)

`web-console`, `flag-rules`, `setup-tooling` and `named-senders` (specs in `.scratch/`; ADR-0056 to ADR-0060, ADR-0065 to ADR-0067).

- The API process serves the operator console at `/console` and the docs at `/docs` from `web/`'s engine build; `web/` also builds the public landing page, which a self-hosted engine never serves (ADR-0065). The console signs in with a bearer token kept in `sessionStorage`, and `GET /v1/token` tells it which token it holds; the operator pages show only in an `OPERATOR_TOKEN` session.
- A Dispatch can be cancelled only before it is claimed (ADR-0056). Flag Rules (six kinds, optionally scoped to one Sender) are checked at submission and hold the whole Dispatch until someone with the Operator Token releases it or anyone cancels it; every release, cancel and rule change is an Operator Action (ADR-0057, ADR-0058).
- The API never calls the Signer; the worker reads each Sender's pins and records them (ADR-0059).
- A chain can have several named Senders in a senders file, chosen per Dispatch, with claims, the Funding Check, nonces, bundling and Proposals per Sender (ADR-0060).
- `pnpm dispatch init` writes the Signer config and `.env` and can start the services. `pnpm dispatch doctor`, the worker every five minutes, and `GET /v1/setup` run one registry of setup checks, per Sender (ADR-0067).
- Proven live on Solana devnet with two named Senders, a scoped rule, a hold and a release. Each feature was also run live on its own branch.

### Flow coverage and nonce resilience (PRs #176 to #178, landed by #181)

`.scratch/flow-coverage/spec.md` and `.scratch/nonce-resilience/spec.md`; ADR-0061 to ADR-0064. Every kind of Dispatch seen and explained in the console, and a Base nonce taken by another sender no longer fails a payment. Each part was verified offline (`pnpm test:offline`, `web/` tests, both builds) and run live on devnet or Base Sepolia.

- The Known Asset registry: seeded from `*_KNOWN_TOKENS`, extended by operators with metadata read from the chain (#161, ADR-0061), and the console's Assets page with asset names everywhere (#162).
- Effects recorded once at confirmation and calls decoded on read by built-in decoders (#163, ADR-0063), and the contract registry of operator-added ABIs and Anchor IDLs, with the console's Contracts page and call view (#164). Migration `0029_known_contracts` carries a hand-written notify trigger that drizzle-kit does not generate.
- Who approved a Proposal and how many approvals remain (#165).
- The error catalogue in the console and Rejected Requests (#166, ADR-0062).
- A Base transaction whose nonce another sender took, and which never landed, is sent again at the next free nonce, up to 3 times; the worker records the nonces another sender used and reports them as `foreignActivity` and a `sender.exclusive` setup check; the console shows the resend and warns on the Sender (#171 to #174, ADR-0064). One engine per Sender stays the rule.
- `scripts/flows/` drives each flow against devnet and Base Sepolia and screenshots the console (#160).
- The Tokens setup check runs in the API and doctor, not the worker, which is never given the tokens.
- The console names a Dispatch by what it carries, shows a Relay's signer, target and value, labels a Bulk Call with its aggregator and `allowFailure`, gives each fee bump's fees, keeps the Held stage in the flow after a release or cancel, lists every hash in a partial, and headlines a Sender's native coin (#168). The API adds the optional fields this needs: `retryPolicy`, `bulkCall`, a Relay's `signer`, `target` and `value`, a Base `written` entry's `fee`, and `callCount` and `heldBy` on list rows.
- Timeline entries follow the order things happened, from stored times rather than inferred ones; a cancelled Dispatch returns `cancellation` (`at`, `tokenKind`, `reason`); a Base revert names its reason from an `eth_call` replay (#169). Rows 4, 6 to 10 and 13 of `scripts/flows/` ran after these changes.
- `scripts/flows/` covers every row of the spec's table, 1 to 14 (#167). It creates a fresh 2-of-3 Squads multisig on devnet and a fresh 2-of-3 Safe 1.4.1 on Base Sepolia, with the Safe's executor registered as a delegate, and sends through them as `treasury` Senders in the senders file, beside the plain `payouts` and `refunds` Senders, with the dev Signer holding their keys under the pinned policies. Every row ran on `main` after #185, and the examples in the Assets, contract, multisig and error docs were run against that engine.

### Spending allowance

`.scratch/spending-allowance/spec.md`; ADR-0069. A Multisig Sender can pay a Dispatch without a vote when all of it fits a spending limit its Approvers gave the engine's key, in Squads or in Safe's allowance module. Off by default, and turned on in two places: the engine's setting and `allowSpendingLimit` in the Signer's policy. Rows 15 and 16 of `scripts/flows/` ran it through the API, the worker and a separate Signer.

### Signed payments

`.scratch/signed-payments/spec.md`; ADR-0070. A key with `requireSignedPayments` in its Signer policy pays only from a list of payments the caller's own system signed, once each, so a compromised engine cannot pay a stranger. The Signer keeps a record (`SIGNER_RECORD`, `node:sqlite`) and reads each chain through its own RPC. `POST /v1/dispatch` takes the list as `signedPayments` in place of `items`. Off by default. Rows 17 and 18 of `scripts/flows/` ran it live, the second as an attacker with the Signer's token, and rows 15 and 16 ran again with the rule on the allowance keys (`FLOWS_SIGNED_ALLOWANCE=1`).

### Partly built

- Paying for x402 APIs: `.scratch/x402-purchases/spec.md`; ADR-0071. A key signs an x402 purchase only for a seller on a list the caller's own system signed, within that list's caps. USDC on Base first. Built: the Signer's part (#201), and the engine's (#202, #203): `/v1/purchases`, `src/purchases/`, and the Funding Check leaving promised money alone. Not built (#204): the console's view, a guide, a helper for the x402 SDK, and rows 19 and 20 of `scripts/flows/`.

### Unproven

- Purchases on Base Sepolia itself, with a real seller or a hosted facilitator, and signed by a KMS or Privy key. On a local fork, `@x402/evm`'s own facilitator code took a purchase through the real USDC contract and the engine settled it.
- Signed payments on Base Sepolia itself: rows 16 to 18 ran on a local fork for Base.

- The Safe allowance on Base Sepolia itself and with Safe's hosted service: row 16 ran on a local fork, with `scripts/flows/safe-service.ts` in the service's place, because the shared Base key has no test ETH. Safe's allowance module 0.1.0, which exists on Base mainnet only, has not run at all.
- The opt-in multisig e2e tests (`RUN_SQUADS=1`, `RUN_SAFE=1`) themselves, against a Multisig Sender in a senders file. The same paths, and the Signer pin check against a live Signer, ran in `scripts/flows/` rows 11 and 12.
- `init` starting the services under Docker Compose, and the setup checks against live Base.
- The AWS KMS backend against a real key (#61).
- Anything on mainnet.

### Open issues

Every open issue carries one status label (see above).

- `in-review`: #188 to #191 (four small console fixes, PRs #192 to #195).
- `blocked`: #175 (the Safe executor key, the foreign-nonce record write, duplicate warnings).
- `waiting`: #61 (needs operator AWS keys), #91 (a human checks that the Squads app shows a batch's contents), #96 (human checks before mainnet: Squads app labels and rent collector, Safe plan quotas, delegate removal, self-hosting).
