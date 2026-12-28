# Sign your payments

Your own system can sign each list of payments with a key that Dispatch never holds. The Signer then pays only what a signed list says, and pays it once. Someone who takes over your Dispatch server, or steals its API token, cannot pay themselves.

This guide is for the developer whose system creates the payments. The operator first turns the rule on for a Sender's key: [Pay only from signed lists](../self-hosting/signer.md#pay-only-from-signed-lists). Payments of coins and tokens can be signed for on Solana and Base. Contract calls, Bulk Calls and Relay Dispatches cannot.

## What it stops

With the Dispatch server taken over, this is what an attacker can do:

| | Without signed lists | With signed lists |
| --- | --- | --- |
| Pay a stranger | Yes, within the Signer's policy | No |
| Change an amount | Yes, within the policy | No |
| Pay the same person twice | Yes | No |
| Spend the balance on network fees | Yes | Up to `maxFeePerTransaction` on each transaction |
| Delay payments, or lie about their status | Yes | **Yes** |

It does not help if the attacker reaches the system that signs the lists, or the Signer. Keep all three on different machines.

## 1. Make a signing key

Do this on the machine that creates your payments, never on the Dispatch server:

```sh
openssl genpkey -algorithm ed25519 -out payments-key.pem
openssl pkey -in payments-key.pem -pubout -outform DER | openssl base64
```

The second command prints the public key, one line that starts with `MCowBQYDK2VwAyEA`. Give that line to the operator. Keep `payments-key.pem` secret: whoever has it can sign payments.

## 2. Sign a list

A signed list is a JSON Web Token with an Ed25519 signature, so any JWT library that supports `EdDSA` can make one. These two write the same token:

```js title="Node.js"
// sign-payments.mjs. Needs nothing beyond Node.js.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const key = createPrivateKey(readFileSync('payments-key.pem'));
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signPayments({ id, network, sender, payments }) {
  const now = Math.floor(Date.now() / 1000);
  const body = [
    part({ alg: 'EdDSA', typ: 'dispatch-payments+jwt' }),
    part({ jti: id, iat: now, exp: now + 24 * 60 * 60, network, sender, payments }),
  ].join('.');
  return `${body}.${sign(null, Buffer.from(body), key).toString('base64url')}`;
}

console.log(
  signPayments({
    id: 'payroll-2026-12',
    network: 'eip155:84532',
    sender: '0xaB18956b2fbB62e952021B700A28666127439366',
    payments: [
      { recipient: '0x8ba1f109551bD432803012645Ac136ddd64DBA72', asset: 'ETH', amount: '50000000000000' },
    ],
  }),
);
```

```python title="Python"
# sign_payments.py. Needs: pip install "pyjwt[crypto]"
import time
import jwt

KEY = open("payments-key.pem").read()

def sign_payments(id, network, sender, payments):
    now = int(time.time())
    claims = {
        "jti": id,
        "iat": now,
        "exp": now + 24 * 60 * 60,
        "network": network,
        "sender": sender,
        "payments": payments,
    }
    return jwt.encode(claims, KEY, algorithm="EdDSA", headers={"typ": "dispatch-payments+jwt"})

print(sign_payments(
    id="payroll-2026-12",
    network="eip155:84532",
    sender="0xaB18956b2fbB62e952021B700A28666127439366",
    payments=[
        {"recipient": "0x8ba1f109551bD432803012645Ac136ddd64DBA72", "asset": "ETH", "amount": "50000000000000"},
    ],
))
```

The header is always `{ "alg": "EdDSA", "typ": "dispatch-payments+jwt" }`. The claims are:

| Claim | What it holds |
| --- | --- |
| `jti` | Your own id for the list, such as the payroll run. It must equal the `Idempotency-Key` you send. |
| `iat` | When you signed it, in whole seconds since 1970. |
| `exp` | When it stops being valid, at most 30 days after `iat`. |
| `network` | Which network it may pay on, from the table below. |
| `sender` | The address that pays: the Sender's own, or the Safe or the Squads vault. [List Senders](../openapi.yaml#list-senders) shows it. |
| `payments` | What to pay, in order. Each has a `recipient`, an `asset` and an `amount`. |

An `amount` is a whole number in the asset's smallest unit, as a string. An `asset` is `ETH`, `SOL`, or the **address** of a token: its contract on Base, its mint on Solana. A symbol such as `USDC` is refused, because it is a name on the Dispatch server and an attacker there could point it at another token. [List Known Assets](../openapi.yaml#list-known-assets) shows each token's address, which you should check against the token's own site once.

| Network | `network` |
| --- | --- |
| Base | `eip155:8453` |
| Base Sepolia | `eip155:84532` |
| Solana | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| Solana devnet | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` |

Do not take the network or the Sender's address from the Dispatch server each time you sign. Keep them in your own system's configuration.

## 3. Send it

Send the token as `signedPayments`, in place of `items`:

```sh
curl -s -X POST "$DISPATCH_URL/v1/dispatch" \
  -H "Authorization: Bearer $DISPATCH_TOKEN" \
  -H "Idempotency-Key: payroll-2026-12" \
  -H "Content-Type: application/json" \
  -d "{ \"chain\": \"base\", \"sender\": \"signed\", \"signedPayments\": \"$(node sign-payments.mjs)\" }"
```

```json
{ "dispatchId": "1725e773-cae8-4385-b322-153ce29edbaa", "status": "queued" }
```

The engine reads the list first, and answers a mistake in it with a `400` and the code `INVALID_SIGNED_PAYMENTS`. That check is there to help you. The one that protects the money is the Signer's, which repeats all of it before it signs.

If your request times out, send it again with the same id. You can send the same token, or sign the same payments again: either way the engine answers with the Dispatch it already created. Different payments under an id that is already used are refused with `409` and `IDEMPOTENCY_KEY_REUSED`.

A plain request with `items` for this Sender is a `400` with `SIGNED_PAYMENTS_REQUIRED`. The API learns which Senders need a list from the worker, every five minutes. Until then it accepts the plain request, and its items fail with `SIGNER_REFUSED`.

## 4. Follow it

Nothing else changes. [Get a Dispatch](../openapi.yaml#get-a-dispatch) returns one item per payment, in your order, and adds when the list was signed and when it expires. Left out here is the item's `effects` block:

```json
{
  "dispatchId": "1725e773-cae8-4385-b322-153ce29edbaa",
  "mode": "managed",
  "chain": "base",
  "sender": { "name": "signed", "address": "0xaB18956b2fbB62e952021B700A28666127439366" },
  "createdAt": "2026-12-23T14:21:20.955Z",
  "status": "confirmed",
  "retryPolicy": false,
  "signedPayments": {
    "issuedAt": "2026-12-23T14:21:20.000Z",
    "expiresAt": "2026-12-24T14:21:20.000Z"
  },
  "items": [
    {
      "type": "payment",
      "recipient": "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
      "asset": "ETH",
      "decimals": 18,
      "amount": "50000000000000",
      "status": "confirmed",
      "transactionHash": "0xab395845e15da9a9e21ea48ce84b5cc3a2d0d8beb4421fb7bf5504fa9af0891d",
      "error": null
    }
  ]
}
```

The list must still be valid when the Signer signs, not only when you send it. Leave time for a [Flag Rule](./flag-rules.md) that may hold the Dispatch, and for topping up the Sender. A day suits most payouts.

From a Multisig Sender, a payment inside the [allowance](./multisig.md#allowance) needs a signed list. A Dispatch without one goes to the Approvers, who decide on it as usual.

## When a payment does not go out

| What you see | What happened | What to do |
| --- | --- | --- |
| `failed`, `SIGNER_REFUSED`, `… it expired at …` | The list ran out before the Signer was asked. Nothing was paid. | Check the chain, then sign the payments again under a new id. |
| `failed`, `SIGNER_REFUSED`, any other reason | The transaction is not what you signed for, or breaks another rule. Nothing was paid. | Read the reason. If your list was right, find out why the engine asked for something else. |
| `failed`, any other code | As for any payment. Nothing was paid. | [Errors](../errors.md#error-codes) says what to do. Check the chain, then sign again under a new id. |
| `abandoned`, `ALREADY_SENT` | The chain already has a transaction for this payment, and `message` names it. The engine had lost track of it, for example after a restored database backup. | Look the transaction up. If it paid, you are done. If it reverted, sign again under a new id. |
| `queued` or `broadcasting` for some minutes | An earlier transaction for the same payment may still land. The Signer waits until it cannot. | Wait. |

## Rules to keep

- **Check the chain before you sign the same payment again.** A server that was taken over can say `failed` about a payment that landed. Your new list has a new id, so the Signer sees a new payment and signs it. Look up the recipient on a block explorer, or read the chain through your own provider.
- **One id, one list.** The engine answers an id it knows with the first Dispatch, and the Signer refuses an id it has seen with other payments. Different payments need a new id.
- **Keep lists short-lived.** A list you no longer want stays valid until `exp`. Cancelling the Dispatch stops the engine, not an attacker who has a copy of the list.
- **To replace the key,** give the operator the new public key, let the Signer accept both, move your system to the new one, then have the old one removed.
