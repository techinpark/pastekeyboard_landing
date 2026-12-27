// node --test website/test  (make website-test)
// revenuecat-cancel 함수: 토큰이 없으면 조용히 200, 실제로 보냈거나 실패했을 때만 Discord 알림
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import handler, { shouldSend, buildMessage } from "../functions/revenuecat-cancel.mjs";

const AUTH = "test-auth";
const DISCORD = "https://discord.test/webhook";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = { project_id: "demo", client_email: "sa@demo.test", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };

let calls;
let fcmStatus;
const realFetch = globalThis.fetch;
const saved = {};

beforeEach(() => {
  calls = [];
  fcmStatus = 200;
  for (const k of ["RC_WEBHOOK_AUTH", "FCM_SERVICE_ACCOUNT", "DISCORD_WEBHOOK_URL"]) saved[k] = process.env[k];
  process.env.RC_WEBHOOK_AUTH = AUTH;
  process.env.FCM_SERVICE_ACCOUNT = JSON.stringify(SA);
  process.env.DISCORD_WEBHOOK_URL = DISCORD;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body });
    if (String(url).startsWith("https://oauth2.googleapis.com")) return new Response(JSON.stringify({ access_token: "x" }), { status: 200 });
    if (String(url).startsWith("https://fcm.googleapis.com")) return new Response("{}", { status: fcmStatus });
    return new Response(null, { status: 204 });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const event = (extra = {}, attrs = {}) => ({
  type: "EXPIRATION",
  expiration_reason: "UNSUBSCRIBE",
  store: "APP_STORE",
  environment: "PRODUCTION",
  product_id: "monthly",
  country_code: "KR",
  subscriber_attributes: Object.fromEntries(Object.entries(attrs).map(([k, value]) => [k, { value }])),
  ...extra,
});

const post = (body, auth = AUTH) =>
  handler(new Request("https://x.test/api/revenuecat-cancel", {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  }), process.env);

const discordCalls = () => calls.filter((c) => c.url === DISCORD);
const fcmCalls = () => calls.filter((c) => c.url.startsWith("https://fcm.googleapis.com"));

test("토큰 없는 만료: 200 으로 답하고 Discord·FCM 호출 없음", async () => {
  const res = await post({ event: event() });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "no token");
  assert.equal(discordCalls().length, 0);
  assert.equal(calls.length, 0);
});

test("토큰 없는 해지: 200 으로 답하고 Discord 알림 없음", async () => {
  const res = await post({ event: event({ type: "CANCELLATION", cancel_reason: "UNSUBSCRIBE" }) });
  assert.equal(res.status, 200);
  assert.equal(discordCalls().length, 0);
});

test("토큰 있는 만료: FCM 으로 보내고 Discord 에 '보냄' 알림", async () => {
  const res = await post({ event: event({}, { fcm_token: "tok", app_language: "ko" }) });
  assert.equal(await res.text(), "sent");
  assert.equal(fcmCalls().length, 1);
  const sent = JSON.parse(fcmCalls()[0].body).message;
  assert.equal(sent.token, "tok");
  assert.equal(sent.data.linkURL, "pastekeyboard://payment");
  const notes = discordCalls().map((c) => JSON.parse(c.body).content);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /재구독 안내 푸시 보냄/);
  assert.doesNotMatch(notes[0], /이전 버전/);
});

test("FCM 실패: 200 으로 답하고 Discord 에 실패 알림", async () => {
  fcmStatus = 404;
  const res = await post({ event: event({ type: "CANCELLATION", cancel_reason: "UNSUBSCRIBE" }, { fcm_token: "old" }) });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "fcm 404");
  const notes = discordCalls().map((c) => JSON.parse(c.body).content);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /설문 푸시 실패 404/);
});

test("인증 실패는 401, 대상 아닌 이벤트는 skip", async () => {
  assert.equal((await post({ event: event() }, "wrong")).status, 401);
  const res = await post({ event: event({ store: "PLAY_STORE" }, { fcm_token: "t" }) });
  assert.equal(await res.text(), "skip");
  assert.equal(calls.length, 0);
});

test("shouldSend·buildMessage 규칙", () => {
  assert.equal(shouldSend(event({ expiration_reason: "CUSTOMER_SUPPORT" })), false);
  assert.equal(shouldSend(event({ type: "CANCELLATION", cancel_reason: "BILLING_ERROR" })), false);
  const { lang, message } = buildMessage(event({ type: "CANCELLATION" }, { app_language: "zh-Hant-TW", fcm_token: "t" }));
  assert.equal(lang, "zh-Hant");
  assert.match(message.data.linkURL, /churn-survey\/\?src=cancel_push&lang=zh-Hant/);
});

test("TEST, invalid payload and missing configuration never send messages", async () => {
  assert.equal(await (await post({ event: { type: "TEST" } })).text(), "test ok");
  assert.equal((await post({})).status, 400);
  process.env.FCM_SERVICE_ACCOUNT = "invalid";
  assert.equal((await post({ event: event({}, { fcm_token: "example" }) })).status, 503);
  assert.equal(calls.length, 0);
});
