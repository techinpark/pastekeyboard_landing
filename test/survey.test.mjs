import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { handleSurvey } from "../functions/survey.mjs";

const premium = { "form-name": "premium-survey", usage: "work", reason: "alias",
  feature: "sync", date_feature: "often", keep: "5", comment: "안녕 @everyone", lang: "ko" };
const churn = { "form-name": "churn-survey", usage: "personal", reason: "other",
  reason_other: "test", feature: "other", feature_other: "example", comeback: "feature", lang: "zh-Hant" };
const writes = [], notices = [];
const save = async (...params) => { writes.push(params); };
const original = { fetch, env: process.env };
beforeEach(() => {
  writes.length = notices.length = 0;
  process.env = { ...original.env, DISCORD_WEBHOOK_URL: "https://discord.test/hook" };
  globalThis.fetch = async (url, options) => {
    notices.push([url, JSON.parse(options.body)]);
    return new Response(null, { status: 204 });
  };
});
afterEach(() => { globalThis.fetch = original.fetch; process.env = original.env; });

function submit(fields, put = save, headers = {}) {
  const req = new Request("https://pastekeyboard.com/api/survey", {
    method: "POST", headers: { origin: "https://pastekeyboard.com", ...headers },
    body: new URLSearchParams(fields),
  });
  return handleSurvey(req, { ...process.env, DB: { prepare: sql => ({
    bind: (...args) => ({ run: async () => sql.startsWith("INSERT") ? put(...args) : undefined })
  }) }});
}
for (const sample of [premium, churn]) {
  test(sample["form-name"] + " saves private JSON and sends one localized notification", async () => {
    const response = await submit({ ...sample, ignored: "discard" });
    assert.equal(response.status, 204);
    assert.equal(writes.length, 1);
    const [key, form_name, timestamp, json] = writes[0];
    assert(key && timestamp);
    const data = JSON.parse(json);
    assert.deepEqual({ ...data, "form-name": form_name }, sample);
    assert.equal(notices.length, 1);
    const [url, payload] = notices[0];
    assert.equal(url, "https://discord.test/hook");
    assert.deepEqual(payload.allowed_mentions.parse, []);
    assert.match(payload.embeds[0].title, sample === premium ? /프리미엄/ : /취소/);
  });
}
test("rejects invalid input and silently drops bots before any side effects", async () => {
  for (const invalid of [{ keep: "9" }, { reason: "constructor" }, { usage: "" },
    { comment: "x".repeat(2001) }, { "form-name": "unknown" }, { lang: "__proto__" }]) {
    assert.equal((await submit({ ...premium, ...invalid })).status, 400);
  }
  assert.equal((await submit(premium, save, { origin: "https://unrelated.test" })).status, 403);
  assert.equal((await submit(premium, save, { "content-type": "application/json" })).status, 415);
  assert.equal((await submit({ ...premium, comment: "x".repeat(33000) })).status, 413);
  assert.equal((await submit({ ...premium, "bot-field": "spam" })).status, 204);
  assert.equal(writes.length + notices.length, 0);
});
test("no false success when storage or settings are unavailable", async () => {
  assert.equal((await submit(churn, async () => { throw new Error(); })).status, 503);
  delete process.env.DISCORD_WEBHOOK_URL;
  assert.equal((await submit(churn)).status, 503);
  assert.equal(writes.length + notices.length, 0);
});
test("a Discord outage does not discard a stored submission or log its contents", async (t) => {
  globalThis.fetch = async () => new Response(null, { status: 429 });
  const errors = t.mock.method(console, "error", () => {});
  assert.equal((await submit(premium)).status, 204);
  assert.equal(writes.length, 1);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(errors.mock.calls[0].arguments[1], writes[0][0]);
  assert(!JSON.stringify(errors.mock.calls[0].arguments).includes(premium.comment));
});
test("both forms use the new endpoint", () => {
  const root = new URL("../", import.meta.url);
  for (const path of ["/survey/", "/churn-survey/"]) {
    const html = readFileSync(new URL((existsSync(new URL("static/survey/index.html", root)) ? "static" : ".") + path + "index.html", root), "utf8");
    assert.match(html, /action="\/api\/survey"/);
    assert.match(html, /fetch\(form.action/);
  }
});
