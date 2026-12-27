Status: approved 2026-12-25; steps 1 to 3 built, step 4 not; decisions in ADR-0071

# Paying for x402 APIs

## In one page

**The idea.** An agent or server can pay for x402 APIs through Dispatch. If it is hacked, or Dispatch is, the money can only go to sellers the company signed for, up to the caps it signed for.

**What x402 is.** A seller answers a request with HTTP `402` and a price. The buyer signs a payment, sends the request again with that signature in a header, and gets the answer. On Base the signature is usually a USDC transfer authorization (EIP-3009). The seller's payment service, called a facilitator, sends it to the chain and pays the gas.

**Why Dispatch.** To pay this way today, an agent holds a key that can spend everything in its wallet. Signed payments (ADR-0070) do not fit as they are: the price is known only when the seller answers, so whatever signs each payment would have to be the agent itself.

**How it works**

1. The company's own system signs a list of sellers: which address, which token, the most per payment, the most in total, and when the list ends. Its key never touches Dispatch or the agent.
2. The agent calls an API and gets a `402` with a price.
3. It sends that price and the seller list to Dispatch.
4. The Signer checks the list, checks the seller and the caps, writes the purchase down, and signs.
5. Dispatch returns the signature in the same request. The agent sends it to the seller and gets its answer.
6. Dispatch watches the chain and records whether the seller took the money.

**What someone who takes over the agent or the Dispatch server can do**

| | Agent holds the key | With a seller list |
|---|---|---|
| Pay a stranger | Yes | No |
| Pay a listed seller more than its cap | Yes | No |
| Empty the wallet | Yes | Only up to what is left of the caps |
| Buy things nobody wanted from a listed seller | Yes | **Yes, up to the caps** |
| Delay purchases, or lie about their status | Yes | **Yes** |

The most that can be lost is the sum of the totals on the lists still valid. Two sellers at 50 USDC each is 100 USDC.

**What it does not stop.** A hack of the system that signs the lists, or of the Signer. A listed seller that takes the money and answers badly. So the list key must be on neither the agent's machine nor the Dispatch server.

**First version**

- USDC on Base and Base Sepolia, x402 version 2, the `exact` scheme with EIP-3009.
- Plain Senders only.
- Off by default, turned on per key in the Signer's policy.

**Not in the first version**

- **Solana.** The buyer signs a transaction that the facilitator then signs too. Signing twice for one purchase is safe on Base because of the nonce (below); on Solana it needs ADR-0070's chain reads.
- **Sellers that use a new address for each request.** They cannot be on a list.
- **Any seller, up to a total.** See "Three choices, and what they cost".
- **Multisig Senders**, other tokens, x402 version 1, and the `upto` and `batch-settlement` schemes.
- **Selling through x402.**

**Build order**

1. Signer: the seller list, the caps, the new request kind and its record.
2. Engine: `POST /v1/purchases`, the worker that signs, and the reads.
3. Engine: what became of each purchase, and the Funding Check counting money promised but not yet taken.
4. Console, guide, a small helper for the x402 SDK, and rows 19 and 20 of `scripts/flows/`.

Steps 2 and 3 ship together. Without step 3 a payout could be sent with money already promised to a seller.

## Three choices, and what they cost

Confirmed 2026-12-25.

1. **No list, no purchase.** There is no way to allow any seller up to a total. That would suit an agent that finds new APIs by itself, but a hacked one could then pay the attacker the whole total.
2. **A key that buys also needs `requireSignedPayments`.** Otherwise a hacked engine skips the seller list and asks for an ordinary USDC transfer. The cost is that this Sender's normal payouts then need signed lists too, so purchases are best given their own Sender with a small balance.
3. **A cap counts what was signed, not what was taken.** If a seller never takes a payment, that amount stays used until the list ends. It keeps the Signer's rule to one sum. Giving it back later needs a chain read in the Signer.

## For the build

### The seller list

A compact JWS over Ed25519, read by the same code as a Signed Payment List. Its own `typ`, `dispatch-sellers+jwt`, so neither kind can pass as the other.

```json
{
  "jti": "agents-2027-01",
  "iat": 1798761600,
  "exp": 1799366400,
  "network": "eip155:84532",
  "sender": "0xaB18956b2fbB62e952021B700A28666127439366",
  "sellers": [
    {
      "name": "Example Market Data",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerPayment": "50000",
      "maxTotal": "20000000"
    }
  ]
}
```

- `asset` is an address, never a symbol, for ADR-0070's reason. Amounts are base units, as strings. `name` is for people and decides nothing.
- At most 30 days, as for payment lists. One seller and asset appears once. The same `jti` with other sellers is refused.
- Lists add up: a second list for the same seller adds its total to what is left of the first. Nothing cancels a list before `exp`, so keep them short.
- The company must get `payTo` from the seller, such as its docs or a contract. A `402` answer the agent passed on proves nothing.

### The Signer

- **Policy.** `allowSignedSellers` holds the public keys whose seller lists count. EVM keys only. It needs `requireSignedPayments`, and the config refuses it beside `allowedSafe` or `allowedMultisig`. It is reported with the key's other pins (ADR-0055). `chainIds`, `allowedDestinations` (the token contract) and `maxTokenPerTransaction` apply to a purchase as well.
- **Request.** `POST /sign` with `kind: "purchase"`: `chain`, `curve`, `address`, and `purchase: { id, network, asset, payTo, amount, validBefore, sellerList }`. A key without `allowSignedSellers`, or with no policy at all, refuses it.
- **The Signer builds the message.** `from` is the key's own address, `validAfter` is 0, and the domain comes from a built-in table: `USD Coin`, version 2, on Base; `USDC`, version 2, on Base Sepolia. It is never taken from the seller or the engine. Only the type `TransferWithAuthorization` exists in this code.
- **The nonce comes from the purchase id:** `keccak256("dispatch-purchase " + id)`. USDC takes each nonce once per payer, so however many times one purchase is signed, it is paid at most once, and the chain enforces that. It holds even if the Signer's record is lost.
- **Checks, in order:** the policy; the list's signature, network and Sender; the seller and asset are on it; `amount` is within `maxPerPayment`; the id was not used for another purchase; everything signed from this list for this seller, plus `amount`, is within `maxTotal`; `validBefore` is in the future and at most one hour ahead; the list's age, last, against the record's start (ADR-0070).
- **Record.** A `purchases` table in the `SIGNER_RECORD` file: payer, list id, purchase id, seller, asset, amount, `validBefore`, when. The sum and the insert are one transaction, committed before the signature leaves. The same id with the same seller and amount is signed again and counted once.
- **Audit line:** `kind: "purchase"`, the purchase id, the list id, the seller and the amount. `transactionId` is absent: the facilitator makes the transaction.

### The API

`POST /v1/purchases`, with the API token and an `Idempotency-Key`, which is the purchase id.

```json
{
  "chain": "base",
  "sender": "agents",
  "x402Version": 2,
  "paymentRequirements": {
    "scheme": "exact",
    "network": "eip155:84532",
    "amount": "10000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 60,
    "extra": { "name": "USDC", "version": "2" }
  },
  "sellerList": "eyJhbGciOiJFZERTQSIs...",
  "resource": "https://api.example.com/premium-data"
}
```

`paymentRequirements` is the seller's own entry, unchanged. `resource` is a label for the console.

```json
{
  "purchaseId": "5b0e…",
  "status": "signed",
  "validBefore": "2027-01-04T10:01:00.000Z",
  "payload": {
    "signature": "0x…",
    "authorization": { "from": "0x…", "to": "0x…", "value": "10000", "validAfter": "0", "validBefore": "1799056860", "nonce": "0x…" }
  }
}
```

- `payload` is exactly what x402 calls the scheme's payload, so an x402 client puts it in its `PAYMENT-SIGNATURE` header as it is.
- **The API still never calls the Signer** (ADR-0059). It stores the purchase and waits up to 10 seconds for the worker. A purchase that is still `queued` then is a `202`, and the same request with the same key picks it up.
- **The worker is told, not polled.** Its loops sleep two seconds, too slow for a buyer that is waiting. A trigger notifies on insert, as for `known_assets` (ADR-0061), with the poll as the fallback. Purchases have their own loop, so a slow payout never holds one up.
- **A purchase older than 60 seconds is not signed.** It fails with `PURCHASE_TIMED_OUT`, so a worker coming back from an outage does not use up caps for callers that left.
- **Refused with a `400`:** any scheme but `exact`, any `assetTransferMethod` but `eip3009`, any `paymentFlow` but `authorization`, `maxTimeoutSeconds` over an hour, a token other than USDC (`UNSUPPORTED_PURCHASE`); a list with a mistake in it (`INVALID_SELLER_LIST`); a Sender whose key has no `allowSignedSellers` (`PURCHASES_NOT_ALLOWED`). These checks are for a better error. Only the Signer's protect the money.
- `GET /v1/purchases/{id}` and `GET /v1/purchases`. The list, the console and the logs never carry `payload`. The single read has it only while the purchase is `signed`, and it is wiped from the database after that: whoever holds it can use it to claim what was bought.

### What became of it

| Status | Meaning |
|---|---|
| `queued` | Stored, not signed yet. |
| `signed` | The seller can take the money until `validBefore`. |
| `settled` | The seller took it. Final. |
| `expired` | The seller did not take it, and no longer can. Final. |
| `failed` | Never signed: refused by the Signer, not enough money, or timed out. |

- Both final answers come from one read of USDC at Base's `safe` block: `authorizationState(from, nonce)` is true, or it is false and that block's time is at or past `validBefore`. A block's time only goes up, so neither can change later. There is no reorg check to run and no `ABANDONED`.
- The transaction hash comes from USDC's `AuthorizationUsed` event, searched in pages of 200 blocks, the limit on the public RPC. If the RPC refuses, the status is still right and `transactionHash` is null.

### Money promised but not taken

- Before signing, the worker takes the Sender's USDC balance less every `signed` purchase. Too little fails with `INSUFFICIENT_FUNDS`.
- The Funding Check for Managed Dispatches (ADR-0068) subtracts the same sum.
- For up to about a minute a settled purchase is both gone from the balance and still counted. That can refuse a purchase on a nearly empty Sender, and never overspends.
- A purchase uses no ETH and no account nonce, so ADR-0039 and ADR-0064 are untouched. A Sender that only buys needs no ETH.
- Flag Rules do not apply. A hold would outlast the price, and the caps are already checked in the Signer. The console says so on the rules page.

### Plugging into the x402 SDK

The SDK already reads the `402`, picks a price and writes the headers. It takes the signing step as an object, so the helper is one method. A sketch, not run:

```ts
class DispatchScheme implements SchemeNetworkClient {
  readonly scheme = 'exact';
  async createPaymentPayload(x402Version: number, paymentRequirements: PaymentRequirements) {
    const { payload } = await buy({ x402Version, paymentRequirements, idempotencyKey: randomUUID() });
    return { x402Version, payload };
  }
}
```

The id should be random. The nonce is public on the chain, so a guessable id such as `invoice-4471` could be confirmed by anyone who guesses it.

### Glossary, added to `CONTEXT.md` with the build

- **Purchase:** one x402 payment. The Signer signs it, the seller's facilitator sends it, and the engine only tracks it. Never a Dispatch: the engine sends nothing. _Avoid_: x402 Dispatch, Order, Authorization.
- **Signed Seller List:** the sellers a caller's own system lets a Sender buy from, each with a cap per payment and in total, signed with a key neither the engine nor the Signer holds. _Avoid_: Allowance (a multisig's, on the chain), Budget, Mandate.

## How we prove it

- **Row 19, a purchase.** A small seller on this machine, the public facilitator at `x402.org`, and a Sender with test USDC. The purchase is signed, the seller answers, and the console shows `settled` with its hash. A second one is never sent to the seller and ends `expired`.
- **Row 20, a hacked engine.** With the Signer's token and a real seller list, ask for: a seller not on the list, more than `maxPerPayment`, purchases past `maxTotal`, a forged list, a payment list in place of a seller list, a two-hour `validBefore`, a used id with another amount, and an ordinary USDC transfer. The Signer refuses them all. Then the same purchase is signed twice, both are sent to the chain, and only one lands.
- **Base Sepolia itself, not a fork.** The facilitator pays the gas, so the empty test key does not matter. It needs test USDC from Circle's faucet, which a person has to request. Until then row 19 can run on a local fork with a facilitator we run.

## What was checked, 2026-12-25

Read-only, with throwaway keys that hold nothing:

- **USDC accepts these signatures.** On Base and Base Sepolia, a simulated `transferWithAuthorization` signed over the plain digest, with a hashed nonce, passes the signature check and stops at the empty balance. Another key, a changed amount and a changed payee each give `invalid signature`. A past `validBefore` gives `authorization is expired`.
- **The two names differ.** USDC's own domain is `USD Coin` on Base and `USDC` on Base Sepolia, both version 2. Our hash of each matches the contract's.
- **Settlements can be found.** On Base Sepolia, `AuthorizationUsed` was found again by payer and nonce, and the transaction read had been sent by someone other than the payer.
- **`safe` is usually under a minute behind:** 16 to 55 seconds in six readings on both networks. One earlier reading on Base Sepolia was 829 blocks, about 27 minutes, so the design waits for the block and never for a fixed time.
- **The public facilitator** lists `exact` on `eip155:84532`, version 2. Settling through it was not tried.

Not checked: a full purchase, any real seller, and how many sellers use a new address per request.

Sources: the x402 Foundation's repo at commit `2637197` ([protocol](https://github.com/x402-foundation/x402/blob/263719706042a1472d96b04ff0bc202bf4c60035/specs/x402-specification-v2.md), [`exact` on EVM](https://github.com/x402-foundation/x402/blob/263719706042a1472d96b04ff0bc202bf4c60035/specs/schemes/exact/scheme_exact_evm.md)). The copy under `coinbase/x402` is two months older.
