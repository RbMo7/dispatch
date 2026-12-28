# The Signer

The Signer holds each Sender's key and answers the engine's `POST /sign` (ADR-0002, ADR-0046), and one read-only route, `GET /keys/{address}/policy` (ADR-0055). It is its own package: the engine never imports it, and vendor SDKs live only here.

This is the reference. To set up and run a production Signer, follow [`docs/self-hosting/signer.md`](../docs/self-hosting/signer.md), the runbook, then clear [`docs/self-hosting/mainnet.md`](../docs/self-hosting/mainnet.md).

## Configuration

Environment variables:

- `SIGNER_AUTH_TOKEN` (required). The bearer token the engine sends. The Signer refuses to start without one.
- `SIGNER_CONFIG` (required). The path to a JSON file mapping each address to where its key lives.
- `PORT`. Defaults to 8421.
- `SIGNER_RECORD`, `SIGNER_BASE_RPC_URL` and `SIGNER_SOLANA_RPC_URL`. Needed only when a policy has [`requireSignedPayments`](#signed-payment-lists): the SQLite file of what was signed, [purchases](#purchases) included, and the Signer's own RPC URL for each chain such a key is on.
- Each backend's own variables, below. Only the backends `SIGNER_CONFIG` names are built, so an unused backend needs none of its variables.

`SIGNER_CONFIG` maps each address to a curve, a backend and a `keyRef` naming the key inside that backend:

```json
{
  "<the Privy wallet's EVM address>": {
    "curve": "secp256k1",
    "backend": "privy",
    "keyRef": "<Privy wallet id>"
  },
  "3fJt3SpG7iWcYfo2MnP8b1LaP3eBhzZ57zHBxWSPWoZe": {
    "curve": "ed25519",
    "backend": "keyfile",
    "keyRef": "dev-sender"
  }
}
```

Backends can be mixed in one Signer. At startup the Signer asks each backend for the address behind each `keyRef`, and refuses to start if any differs from the address it is configured under.

Every request is audited as one JSON line on stdout. A signed request has `decision: "signed"`; a policy read has `kind: "policy-read"` and `decision: "read"`.

## Policy

`GET /keys/{address}/policy`, with the same bearer token, reports what an address is pinned to: `{ address, curve, chainIds?, allowedSafe?, allowedMultisig?, allowSpendingLimit?, allowedRecipients?, maxFeePerTransaction?, requireSignedPayments?, allowSignedSellers? }`, each only when the policy sets it, and nothing else (no key, key reference, destinations or amount caps). EVM pins come back lowercase. `401` for a wrong token, `404 no key for address …` for an address the config doesn't hold. The engine reads it at startup for a Multisig Sender and refuses to start unless the pin matches (ADR-0055). See [`docs/self-hosting/signer.md`](../docs/self-hosting/signer.md#reading-a-keys-pins).

An address may carry a `policy`. The Signer then decodes each transaction before signing it and refuses one that breaks a rule, with `403 { "error": "policy refused", "reason": "..." }`. The engine reports that as `SIGNER_REFUSED`, with the reason in the message, and never retries it. The audit line records the decision as `refused`, with the same reason. An address without a policy is signed for unconditionally, though still only for a caller with the bearer token. The exception is a [purchase](#purchases), which it always refuses.

Every rule is optional, and each is checked on its own. Amounts are decimal strings in base units (wei or lamports, or the token's smallest unit), since JSON numbers can't hold them exactly. An unknown rule, a bad address or a bad amount stops the Signer at startup, so a misspelled rule never goes silently unenforced.

A Base Sender that may only pay two recipients and USDC, up to 0.01 ETH and 500 USDC per transaction:

```json
{
  "0x7499BC37AcA4f0F4a7A982Afdfea340AfDd74e6A": {
    "curve": "secp256k1",
    "backend": "aws-kms",
    "keyRef": "<key id>",
    "policy": {
      "chainIds": [8453],
      "allowedDestinations": [
        "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "0x1111111111111111111111111111111111111111",
        "0x2222222222222222222222222222222222222222"
      ],
      "maxNativePerTransaction": "10000000000000000",
      "maxTokenPerTransaction": { "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913": "500000000" }
    }
  }
}
```

A Solana Sender that may use no program beyond the default ones, up to 1 SOL and 500 USDC per transaction:

```json
{
  "3fJt3SpG7iWcYfo2MnP8b1LaP3eBhzZ57zHBxWSPWoZe": {
    "curve": "ed25519",
    "backend": "privy",
    "keyRef": "<wallet id>",
    "policy": {
      "allowedDestinations": [],
      "maxNativePerTransaction": "1000000000",
      "maxTokenPerTransaction": { "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "500000000" }
    }
  }
}
```

### Rules

- `chainIds` (EVM only). The transaction's chain id must be listed. A transaction without one is refused. Setting it on an `ed25519` address is a config error.
- `allowedDestinations`.
  - EVM. The transaction's `to` must be listed, and so must the `target` of every call inside an `aggregate3Value` (the engine's Bulk Call), at any depth. A contract creation has no `to` and is refused. Addresses compare case-insensitively. A Bulk Call needs both its aggregator and every item's target listed. A Payment in a token needs the token contract listed, not the recipient.
  - Solana. Every instruction's program must be listed, except the ones every payment uses: System, Token, Token-2022, Associated Token and ComputeBudget. An empty list therefore allows plain SOL and SPL payments and nothing else. It does not restrict who receives SOL or tokens; cap the amounts for that. The Signer does not read what a listed program does, and a program called with the Sender's signature can move anything the Sender owns, so listing one trusts it past every cap.
- `maxNativePerTransaction`.
  - EVM. The larger of the transaction's `value` and the sum of the values its `aggregate3Value` calls forward. Multicall3 requires the two to be equal, but an aggregator the caller names might not, so the larger counts, and the two are never added together.
  - Solana. The lamports of every System `Transfer`, `TransferWithSeed`, `CreateAccount`, `CreateAccountWithSeed` and `WithdrawNonceAccount`, summed. A Token instruction that sends an account's lamports on (`CloseAccount`, `WithdrawExcessLamports`, `UnwrapLamports`) does not say how many, so it is refused. So is a program outside the default set that `allowedDestinations` does not list. Rent paid for an account created through another program, such as the Associated Token program creating a recipient's token account, is not counted.
- `maxTokenPerTransaction`, keyed by token contract address (EVM) or mint (Solana).
  - EVM. ERC-20 `transfer(address,uint256)` calls to a capped token, at the top level or inside `aggregate3Value`, summed per token. Any other call to a capped token (`approve`, `transferFrom`, an unknown function) is refused, since it could move the token without being counted. Tokens without a cap are not looked at.
  - Solana. `TransferChecked` instructions (Token and Token-2022), summed per mint. While any token cap is set, every other Token or Token-2022 instruction (`Transfer`, which names no mint, `Approve`, and the rest) is refused for the same reason, as is a `TransferChecked` in a v0 message whose mint comes from an address lookup table, which the Signer can't resolve offline, and a program outside the default set that `allowedDestinations` does not list.
- `allowedSafe` (EVM only, requires `chainIds`). Pins the key to one Safe (ADR-0052). The key then signs only an EIP-1559 `execTransaction` `to` that Safe, and a `safeTransaction` typed-data request for it. Both must be a delegatecall (`operation` 1) to an allowed MultiSendCallOnly, with `safeTxGas`, `baseGas` and `gasPrice` zero and `gasToken` and `refundReceiver` the zero address, so a proposal can never make the Safe refund its executor. Anything else, including calldata that does not decode exactly, is refused. The payments nested inside the MultiSend are not decoded: the owners' confirmation is the control (ADR-0049). Setting it on an `ed25519` address, or with a malformed address, is a config error. Without it, a key that has a policy refuses every Safe transaction.
- `allowedMultiSend` (only with `allowedSafe`). The MultiSendCallOnly contracts a Safe transaction may delegatecall. Defaults to 1.4.1 `0x9641d764fc13c8B624c04430C7356C1C7C8102e2` and 1.3.0 `0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B` and `0x40A2aCCbd92BCA938b02010E17A5b8929b49130D`.
- `allowedMultisig` (Solana only). Pins the key to one Squads multisig (ADR-0049). The key then signs only transactions made of the Squads v4 program's `vaultTransactionCreate`, `proposalCreate`, `vaultTransactionExecute` and `vaultTransactionAccountsClose`, plus ComputeBudget `requestHeapFrame`, `setComputeUnitLimit` and `setComputeUnitPrice`, where each Squads instruction's first account is that multisig and the signing address is the fee payer. Votes (`proposalApprove`, `proposalReject`, both cancels), config transactions, any other program (the System program included) and anything undecodable are refused. The payments nested in the vault transaction are not decoded: the Approvers' vote is the control. `allowedDestinations` still applies, so list the Squads program there if you set it. Setting it on a `secp256k1` address, or with a malformed address, is a config error.
- `allowSpendingLimit` (only with `allowedSafe` or `allowedMultisig`; ADR-0069). `true` lets the key also pay within a spending limit its multisig gave it. Nobody votes on such a payment, so unlike a proposal's it is decoded and held to `maxNativePerTransaction`, `maxTokenPerTransaction` and `allowedRecipients`.
  - EVM. `executeAllowanceTransfer` on Safe's AllowanceModule (0.1.1 `0xAA46724893dedD72658219405185Fb0Fc91e091C`, 0.1.0 `0xCFbFaC74C26F8647cBDb8c5caf80BB5b32E43134`), from the pinned Safe, with this key as the delegate, an empty signature, no `payment` to the sender and no ETH value.
  - Solana. The Squads program's `spendingLimitUse`, for the pinned multisig, with this key as the member. An idempotent creation of the token account of a recipient paid in the same transaction is allowed beside it, paid by this key.
- `allowedRecipients` (only with `allowSpendingLimit`). The only recipients an allowance payment may name: an address on EVM, a wallet and not its token account on Solana. A non-empty list. It does not apply to proposals.
- `maxFeePerTransaction`. The most the transaction can cost the key in network fees.
  - EVM. Gas limit times `maxFeePerGas`, or `gasPrice`. Base's L1 data fee comes on top and is not counted.
  - Solana. 5,000 lamports per required signature, plus the priority fee: the compute-unit price times the unit limit, or times 1,400,000 when the message sets no limit. Rent for new accounts is not counted.
- `requireSignedPayments` (needs `maxFeePerTransaction`; ADR-0070). A non-empty list of Ed25519 public keys, each the base64 of its SubjectPublicKeyInfo. The key then signs only payments from a list signed by one of them, as below.
- `allowSignedSellers` (EVM only, needs `requireSignedPayments`, not with `allowedSafe`; ADR-0071). A non-empty list of public keys, written the same way. The key then also signs [purchases](#purchases) from the sellers on a list signed by one of them.

### Signed payment lists

With `requireSignedPayments`, a `POST /sign` request must carry the lists its payments come from, and which payments of each it makes:

```json
{ "paymentLists": [{ "list": "<compact JWS>", "items": [0, 1] }] }
```

[`docs/guides/signed-payments.md`](../docs/guides/signed-payments.md) has the list's format. The Signer signs only when all of this holds:

- Each list has a valid signature by a listed key, is for this network and this Sender (the Safe or the vault for an allowance payment), is not expired, and is valid for 30 days at most. An id never stands for two different sets of payments.
- The transaction makes exactly the named payments and does nothing else. On EVM it is an EIP-1559 native transfer, ERC-20 `transfer` or, for a multisig's key, `executeAllowanceTransfer`. On Solana it is System `Transfer`, `TransferChecked` from the Sender's own token account to the recipient's own, `spendingLimitUse` for a multisig's key, the creation of a paid recipient's token account, and ComputeBudget instructions. A contract call, a Bulk Call, an address lookup table, a durable nonce or a second signer is refused.
- No earlier transaction for the same payment can still land. Every signature is written to `SIGNER_RECORD` before it is returned. A new transaction for the same payment is signed only at the same nonce (Base), where one of the two can land, or once the Signer's own RPC shows the earlier one never can: its nonce was used by another transaction as of the `safe` block (Base), or its blockhash is at least 300 blocks past and the chain has no trace of it (Solana).

A transaction from a key with `allowedSafe` or `allowedMultisig` that pays nobody, such as a proposal or its execution, needs no list.

A list that breaks these rules is a `403`, as for any rule. Two answers are a `409`, and sign nothing:

- `{ "error": "not yet", "reason" }`. An earlier transaction can still land, or the chain could not be read. Ask again later.
- `{ "error": "already sent", "reason", "transactionId" }`. The chain has a transaction for this payment.

Entries are kept until 30 days after their list expires. If the file is missing at startup, the Signer makes a new one and refuses every list issued before that moment.

### Purchases

An x402 seller is paid with a signature, not a transaction: an EIP-3009 `TransferWithAuthorization` that lets it take one exact amount of USDC. `POST /sign` signs one with `kind: "purchase"`:

```json
{
  "kind": "purchase",
  "chain": "base",
  "curve": "secp256k1",
  "address": "0x1Dd9661FAb2d82731E033c21C46BA009633bf558",
  "purchase": {
    "id": "5f0c1e0a-7f0e-4c53-9b1c-2a8a1d0f6b3e",
    "network": "eip155:8453",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "amount": "10000",
    "validBefore": 1798243200,
    "sellerList": "<compact JWS>"
  }
}
```

The answer is `{ "signature": "<base64>" }`, 65 bytes with a `v` of 27 or 28. A missing or malformed field is a `400`.

The seller list is a compact JWS over Ed25519 with the header `{ "alg": "EdDSA", "typ": "dispatch-sellers+jwt" }`. It is a different `typ` from a payment list's, so neither passes for the other. Its claims:

```json
{
  "jti": "sellers-2026-12",
  "iat": 1798156800,
  "exp": 1798761600,
  "network": "eip155:8453",
  "sender": "0x1Dd9661FAb2d82731E033c21C46BA009633bf558",
  "sellers": [
    {
      "name": "Weather API",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "maxPerPayment": "10000",
      "maxTotal": "5000000"
    }
  ]
}
```

`name` is for people and is not checked. The Signer signs only when all of this holds:

- The key's policy has `allowSignedSellers`, and one of its keys signed the list.
- The list is for this network and this Sender, is not expired, and is valid for 30 days at most. An id never stands for two different sets of sellers or caps.
- The list names the seller for this token, the amount is at most `maxPerPayment`, and everything signed for that seller from this list, this purchase included, is at most `maxTotal`. The total counts what was signed, whether or not the seller took it.
- The purchase id was not used for another purchase. The same purchase can be signed again, and counts once.
- `validBefore`, from when the seller can no longer take the money, is in the future and at most an hour ahead.
- The token is USDC on Base (`eip155:8453`) or Base Sepolia (`eip155:84532`). The Signer has the EIP-712 name and version of both built in, and takes neither from the request.
- `chainIds`, `allowedDestinations` (the token's contract) and `maxTokenPerTransaction` allow it. `maxFeePerTransaction` does not apply, since the seller's side pays the gas.

Anything else is a `403`. There is no `409`, and the Signer does not read the chain. It sets the authorization's nonce to `keccak256("dispatch-purchase " + id)`, and USDC takes each nonce once per payer, so a purchase is paid at most once however often it is signed. `validAfter` is always 0. Use a random id: the nonce is public, so anyone who guesses an id can confirm it on the chain.

Purchases are kept in `SIGNER_RECORD` until 30 days after their list expires, and written before the signature is returned.

### Limits

With any policy set, a Solana transaction that hands over or locks an account is refused: System `Assign`, `AssignWithSeed`, `Allocate`, `AllocateWithSeed` and `AuthorizeNonceAccount`. They name no amount, so no cap applies to them, and no payment needs them.

With a policy set, a transaction the Signer can't read is refused, and the reason names what it couldn't read: bytes that aren't a transaction, an EVM transaction type other than legacy, EIP-2930 or EIP-1559, malformed `aggregate3Value` or `transfer` calldata, System instruction data that doesn't parse, or a Solana message with bytes left over after decoding. An empty `policy: {}` has no rules, but still refuses what it can't read.

Limits are per transaction only. The engine bundles several Payments into one transaction (one Bulk Call chunk on Base, up to a full message on Solana), so a cap applies to a whole bundle, and a batch larger than the cap is refused. A limit across transactions, such as a daily cap, is out of scope for them. The Signer remembers only which signed payments it has signed, and how much each seller list has spent.

An allowed destination is trusted with whatever it does next. The Signer looks inside `aggregate3Value` and refuses Multicall3's other batch functions (`aggregate`, `aggregate3`, `tryAggregate`, `blockAndAggregate`, `tryBlockAndAggregate`) whenever a policy is set, since their inner calls go unread. Any other function of a listed contract can still make calls the policy never sees, so list only contracts you trust that far.

## Backends

### `keyfile`

For development only. It reads raw private keys from a JSON file, `{ "secp256k1": { "<keyRef>": "<hex>" }, "ed25519": { "<keyRef>": "<hex seed>" } }`, and warns at startup.

- `SIGNER_KEYFILE`: the file's path.

`keys.dev.json` and `signer.config.dev.json` are the committed dev keys and their config. `pnpm dev` uses them, and so does Compose until `pnpm dispatch init` sets `SIGNER_CONFIG` to its own config in `signer/local/`.

### `local`

Keys in encrypted files, decrypted into process memory at startup (ADR-0050). The weakest production backend, since the key sits on the Signer's host; prefer `aws-kms` or `privy`. `keyRef` is the key's name. One file per key, `<name>.json`, holding its curve, its address and the key encrypted with AES-256-GCM under a scrypt-derived key, for either curve.

- `SIGNER_KEYSTORE_DIR`: the directory of key files.
- `SIGNER_KEYSTORE_PASSPHRASE` or `SIGNER_KEYSTORE_PASSPHRASE_FILE` (one of the two): the passphrase, or the path to a file holding it.

Manage keys with `pnpm signer keys new|import|list|export-public` (`node dist/cli.js keys ...` in the image). `new` and `import` print only the address; `import` reads the private key (64 hex characters) from stdin. No command prints a private key, and `new` and `import` refuse a passphrase that does not open the keys already in the directory. [`docs/self-hosting/signer.md`](../docs/self-hosting/signer.md#local) has the walkthrough.

The Signer refuses to start on a wrong passphrase, a damaged file or an address that differs from the config. Losing the passphrase loses the keys.

### `privy`

Keys held by Privy server wallets. The private key never leaves Privy; the Signer holds only API credentials. `keyRef` is the Privy wallet id. An Ethereum wallet signs for `secp256k1`, a Solana wallet for `ed25519`.

- `PRIVY_APP_ID`, `PRIVY_APP_SECRET`: the app's API credentials.
- `PRIVY_AUTHORIZATION_KEY` (optional, recommended): the private key of a Privy authorization key, as Privy shows it (`wallet-auth:...`). When set, every signing request is signed with it.

Make each wallet owned by the authorization key and set `PRIVY_AUTHORIZATION_KEY`. Privy then refuses to sign for the wallet unless the request carries that key's signature, so leaked app credentials alone can't sign. Without an owner, the app secret alone is enough. [`docs/self-hosting/signer.md`](../docs/self-hosting/signer.md#privy) shows how to create owned wallets, and the [mainnet checklist](../docs/self-hosting/mainnet.md) requires them.

On `secp256k1` the Signer asks Privy to sign the transaction's keccak256 hash (the `secp256k1_sign` RPC; Privy refuses `raw_sign` for Ethereum wallets), lowers a high `s` and finds the recovery bit against the wallet's address. On `ed25519` it sends the Solana message to Privy as an unsigned transaction (`signTransaction`), so Privy's own transaction policies still apply. Either way, a signature that doesn't verify for the wallet's address is never returned.

### `aws-kms`

Keys held in AWS KMS, for both curves: a secp256k1 key signs for Base, an Ed25519 key for Solana. The private key never leaves KMS. `keyRef` is the key id, key ARN or alias ARN.

The Signer has no variables of its own for this backend. The AWS SDK finds the region and credentials through its standard provider chain: `AWS_REGION`, then `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, a profile (`AWS_PROFILE`), or the instance or task role it runs under. Prefer a role to long-lived access keys.

Each key is an asymmetric signing key (`SIGN_VERIFY`) with the key spec its curve needs:

| Curve | Chain | Key spec |
| --- | --- | --- |
| `secp256k1` | Base | `ECC_SECG_P256K1` |
| `ed25519` | Solana | `ECC_NIST_EDWARDS25519` |

The Signer refuses to start on a key whose spec doesn't match its address's curve, or whose usage isn't `SIGN_VERIFY`, and names the key, its spec and the spec it needs. Its credentials need only `kms:GetPublicKey` and `kms:Sign`, on those keys alone. The key's address comes from its public key: an EVM address for secp256k1, a base58 Solana address for Ed25519. [`docs/self-hosting/signer.md`](../docs/self-hosting/signer.md#aws-kms) has the commands to create a key, its IAM policy, and how to find its address.

The Signer asks KMS to sign the transaction's keccak256 hash as given (`Sign` with `MessageType: DIGEST` and `ECDSA_SHA_256`), turns the DER signature into `r` and `s`, lowers a high `s`, and finds the recovery bit against the key's address. A signature that doesn't recover to that address is never returned.

On `ed25519` the Signer asks KMS to sign the Solana message itself with pure Ed25519 (`Sign` with `MessageType: RAW` and `ED25519_SHA_512`), the RFC 8032 signature Solana verifies. It never uses `ED25519_PH_SHA_512`, which is HashEdDSA (Ed25519ph) over a digest and produces signatures Solana rejects. AWS documents the signature only as FIPS 186-5's EdDSA signature, which is the 64-byte `R || S`; the Signer refuses any other length, then verifies the signature against the key's address over the message before returning it. KMS signs RAW messages of up to 4096 bytes; a whole Solana transaction, signatures included, is at most 1232.

KMS support for Ed25519 is from the AWS KMS Developer Guide's [key spec reference](https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html): `ECC_NIST_EDWARDS25519` is for signing and verification only, and `ED25519_SHA_512` is the "NIST FIPS 186-5, Section 7.6, EdDSA signature", for which KMS requires `MessageType:RAW`. The 4096-byte limit is from the [`Sign` API reference](https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html).
