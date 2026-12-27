import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import worker from "../worker.mjs";

function db(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
  const binding = {
    prepare(statement) {
      const query = sql.prepare(statement);
      return {bind: (...args) => ({
        run: async () => ({meta:query.run(...args)}),
        first: async field => query.get(...args)?.[field]
      })};
    }
  };
  return {binding,sql};
}

test("a real survey row is saved and marked delivered with a mock Discord webhook", async t => {
  const {binding,sql} = db(t);
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(null,{status:204}));
  const response = await worker.fetch(new Request("https://pastekeyboard.com/survey/", {
    method:"POST", headers:{origin:"https://pastekeyboard.com"},
    body:new URLSearchParams({"form-name":"premium-survey", lang:"ko", usage:"work", reason:"alias", feature:"sync", date_feature:"often", keep:"5", comment:"테스트"})
  }), {DB:binding,DISCORD_WEBHOOK_URL:"https://discord.test"});
  assert.equal(response.status,204);
  const row=sql.prepare("SELECT * FROM surveys").get();
  assert.equal(row.delivery,"sent");
  assert.equal(JSON.parse(row.data).comment,"테스트");
  assert.equal(mock.mock.callCount(),1);
});

test("FCM transient failures can retry, successful event IDs cannot send twice", async t => {
  const {binding, sql} = db(t);
  const key = generateKeyPairSync("rsa", {modulusLength:2048}).privateKey.export({type:"pkcs8", format:"pem"});
  const env={DB:binding,RC_WEBHOOK_AUTH:"test",FCM_SERVICE_ACCOUNT:JSON.stringify({
    private_key:key,project_id:"demo",client_email:"mock@example.test"
  })};
  let attempts=0;
  t.mock.method(globalThis, "fetch", async url => {
    if(url.includes("oauth2.googleapis.com"))return Response.json({access_token:"mock",expires_in:3600});
    attempts++;
    return new Response(null,{status:attempts===1?503:200});
  });
  const send=()=>worker.fetch(new Request("https://pastekeyboard.com/api/revenuecat-cancel",{
    method:"POST",headers:{authorization:"test"},body:JSON.stringify({event:{
      id:"test-event",type:"CANCELLATION",cancel_reason:"UNSUBSCRIBE",store:"APP_STORE",
      subscriber_attributes:{fcm_token:{value:"dummy"}}
    }})
  }),env);
  assert.equal((await send()).status,503);
  assert.equal(await (await send()).text(),"sent");
  assert.equal(await (await send()).text(),"duplicate");
  assert.equal(attempts,2);
  assert.equal(sql.prepare("SELECT state FROM webhook_events").get().state,"done");
});
