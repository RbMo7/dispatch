import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

type Claims = Record<string, unknown>;

/** A company's own system, as Dispatch meets it: a public key in the policy, and lists signed with the other half (ADR-0071). */
export class SellerListIssuer {
  private readonly privateKey: KeyObject;
  /** As in `allowSignedSellers`: base64 of the SPKI DER. */
  readonly publicKey: string;

  constructor() {
    const pair = generateKeyPairSync('ed25519');
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  }

  sign(claims: Claims, header: Claims = {}): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const head = { alg: 'EdDSA', typ: 'dispatch-sellers+jwt', ...header };
    const body = `${part(head)}.${part(claims)}`;
    return `${body}.${sign(null, Buffer.from(body), this.privateKey).toString('base64url')}`;
  }
}
