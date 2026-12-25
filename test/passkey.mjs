// TEST ONLY. Plays the part of a phone: holds a P-256 passkey and answers WebAuthn challenges.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import * as S from "@stellar/stellar-sdk";

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export function passkey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    publicKey: Buffer.concat([Buffer.of(4), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]),
    /** The signature value contracts/test-wallet expects. */
    answer(challenge) {
      const json = Buffer.from(`{"type":"webauthn.get","challenge":"${Buffer.from(challenge).toString("base64url")}","origin":"http://localhost"}`);
      const data = Buffer.concat([createHash("sha256").update("localhost").digest(), Buffer.of(0x1d, 0, 0, 0, 0)]);
      const sig = sign("sha256", Buffer.concat([data, createHash("sha256").update(json).digest()]), { key: privateKey, dsaEncoding: "ieee-p1363" });
      // Phones emit either form of s; Stellar accepts only the low one, so wallets normalise it.
      let s = BigInt(`0x${sig.subarray(32).toString("hex")}`);
      if (s > N / 2n) s = N - s;
      const low = Buffer.concat([sig.subarray(0, 32), Buffer.from(s.toString(16).padStart(64, "0"), "hex")]);
      const field = (k, v) => new S.xdr.ScMapEntry({ key: S.xdr.ScVal.scvSymbol(k), val: S.xdr.ScVal.scvBytes(v) });
      return S.xdr.ScVal.scvMap([field("authenticator_data", data), field("client_data_json", json), field("signature", low)]);
    },
  };
}
