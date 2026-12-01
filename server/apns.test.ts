// bun test server — the APNs JWT and payload, the FCM grant JWT and message, with a throwaway key (no network, no real key).
import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { apnsPayload, makeJwt, withHub } from "./apns.ts";
import { fcmMessage, grantJwt } from "./fcm.ts";
import { watchAgents } from "./push.ts";
import type { Agent, World } from "../web/types.ts";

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

test("FCM: RS256 grant JWT verifies; data-only message with the app's keys", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwt = grantJwt(privateKey, "sa@example.iam.gserviceaccount.com", "https://oauth2.googleapis.com/token", 1_800_000_000_000);
  const [h, c, s] = jwt.split(".");
  expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
  expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({
    iss: "sa@example.iam.gserviceaccount.com",
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: 1_800_000_000,
    exp: 1_800_003_600,
  });
  expect(verify("sha256", Buffer.from(`${h}.${c}`), createPublicKey(privateKey), Buffer.from(s!, "base64url"))).toBe(true);

  const m = fcmMessage("tok", { title: "t", body: "b", kind: "blocked", address: "server-1/t7" }).message;
  expect(m).toEqual({
    token: "tok",
    data: { title: "t", message: "b", channelId: "agents", categoryId: "agentPrompt", threadIdentifier: "server-1/t7", body: '{"kind":"blocked","address":"server-1/t7"}' },
    android: { priority: "HIGH", ttl: "3600s", collapse_key: "server-1/t7" },
  });
  expect("notification" in m).toBe(false);
});

test("hub, turn and since ride in the app's data (APNs body, FCM body JSON); left out when unknown", () => {
  const a = { title: "t", body: "b", kind: "blocked" as const, address: "server-1/t7", hub: "core-1", turn: 4, since: 1_800_000_000_000 };
  const data = { kind: "blocked" as const, address: "server-1/t7", hub: "core-1", turn: 4, since: 1_800_000_000_000 };
  expect(apnsPayload(a).body).toEqual(data);
  expect(JSON.parse(fcmMessage("tok", a).message.data.body!)).toEqual(data);
  expect(apnsPayload({ title: "t", body: "b", kind: "done", address: "t1", turn: 0 }).body).toEqual({ kind: "done", address: "t1", turn: 0 });
});

test("withHub: core id from hello, turn + status time from terminal.list; a failed read leaves them out", async () => {
  const terminals = [{ address: "t1", turn: 9, status_ms: 5 }, { address: "server-1/t7", turn: 3, status_ms: 1234 }];
  const hc = { ready: Promise.resolve({ version: "0.1.21", core: { id: "core-1", name: "hub" } }), call: async () => ({ terminals }) } as any;
  expect(await withHub(hc, { title: "t", body: "b", kind: "blocked", address: "server-1/t7" })).toEqual({ title: "t", body: "b", kind: "blocked", address: "server-1/t7", hub: "core-1", turn: 3, since: 1234 });
  // a terminal that is gone: no turn, so the app only opens it
  expect(await withHub(hc, { title: "t", body: "b", kind: "done", address: "t99" })).toEqual({ title: "t", body: "b", kind: "done", address: "t99", hub: "core-1" });
  const broken = { ready: Promise.reject(new Error("closed")), call: async () => Promise.reject(new Error("closed")) } as any;
  broken.ready.catch(() => {});
  expect(await withHub(broken, { title: "t", body: "b", kind: "blocked", address: "t1" })).toEqual({ title: "t", body: "b", kind: "blocked", address: "t1" });
});

test("clear: silent on both (no alert, no title / message), same collapse key, only the hub added", async () => {
  const a = { title: "", body: "", kind: "clear" as const, address: "server-1/t7" };
  expect(apnsPayload(a)).toEqual({ aps: { "content-available": 1 }, body: { kind: "clear", address: "server-1/t7" } });
  expect(fcmMessage("tok", a).message).toEqual({
    token: "tok",
    data: { body: '{"kind":"clear","address":"server-1/t7"}' },
    android: { priority: "NORMAL", ttl: "3600s", collapse_key: "server-1/t7" },
  });
  const hc = { ready: Promise.resolve({ version: "0.1.21", core: { id: "core-1", name: "hub" } }), call: async () => ({ terminals: [{ address: "server-1/t7", turn: 3, status_ms: 1 }] }) } as any;
  expect(await withHub(hc, a)).toEqual({ ...a, hub: "core-1" });
});

test("watchAgents: one clear when an alerted agent moves on, is looked at in a tab, or is gone", () => {
  const agent = (address: string, status: Agent["status"], since = 1) => ({ address, status, since, spaceName: "s", detail: "d", program: { name: "claude" } }) as unknown as Agent;
  const world = (...agents: Agent[]) => ({ connected: true, agents }) as unknown as World;
  const did: string[] = [];
  let looked = "";
  const watch = watchAgents((x) => x === looked, { alert: (_p, a) => did.push(`alert ${a.address} ${a.status}`), clear: (x) => did.push(`clear ${x}`) });
  watch(world(agent("t1", "working"), agent("t2", "working"), agent("t3", "working")));
  watch(world(agent("t1", "blocked"), agent("t2", "done"), agent("t3", "blocked")));
  expect(did.splice(0)).toEqual(["alert t1 blocked", "alert t2 done", "alert t3 blocked"]);
  // answered elsewhere: t1 working again; t2 Done looked at in the Herdr app = idle; t3 still waiting
  watch(world(agent("t1", "working"), agent("t2", "idle"), agent("t3", "blocked")));
  expect(did.splice(0)).toEqual(["clear t1", "clear t2"]);
  watch(world(agent("t1", "working"), agent("t2", "idle"), agent("t3", "blocked")));
  expect(did.splice(0)).toEqual([]);
  // a herdr-web tab opens t3
  looked = "t3";
  watch(world(agent("t1", "working"), agent("t2", "idle"), agent("t3", "blocked")));
  expect(did.splice(0)).toEqual(["clear t3"]);
  // a new alert, then the terminal is gone
  looked = "";
  watch(world(agent("t1", "done", 2)));
  expect(did.splice(0)).toEqual(["alert t1 done"]);
  watch(world());
  expect(did.splice(0)).toEqual(["clear t1"]);
  // Needs you -> Done: the new alert replaces the old one, no clear
  watch(world(agent("t5", "working")));
  watch(world(agent("t5", "blocked")));
  watch(world(agent("t5", "done", 3)));
  expect(did.splice(0)).toEqual(["alert t5 blocked", "alert t5 done"]);
});
