// bun test server/apns.test.ts — the APNs JWT and payload, with a throwaway key (no network, no real key).
import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { apnsPayload, makeJwt } from "./apns.ts";

test("JWT: ES256 header, iss/iat claims, signature verifies with the public key", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const now = 1_800_000_000_000;
  const jwt = makeJwt(privateKey, "KEYID12345", "TEAMID1234", now);
  const [h, c, s] = jwt.split(".");
  expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEYID12345" });
  expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({ iss: "TEAMID1234", iat: now / 1000 });
  const sig = Buffer.from(s!, "base64url");
  expect(sig.length).toBe(64); // raw r||s, as JWS wants (not DER)
  expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: createPublicKey(privateKey), dsaEncoding: "ieee-p1363" }, sig)).toBe(true);
});

test("payload: the app's categories, thread-id and data under body", () => {
  const p = apnsPayload({ title: "t", body: "b", kind: "blocked", address: "server-1/t7" });
  expect(p).toEqual({
    aps: { alert: { title: "t", body: "b" }, sound: "default", category: "agentPrompt", "thread-id": "server-1/t7" },
    body: { kind: "blocked", address: "server-1/t7" },
  });
  expect(apnsPayload({ title: "t", body: "b", kind: "done", address: "t1" }).aps.category).toBe("agentDone");
  expect("category" in apnsPayload({ title: "t", body: "b", kind: "test" }).aps).toBe(false);
});
