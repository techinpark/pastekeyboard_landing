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

// #264: 전송 결과가 불명확한 이벤트는 다시 보내지 않음. 가짜 FCM·메모리 DB 만 사용
const DISCORD = "https://discord.test/webhook";
const PRIVATE_KEY = generateKeyPairSync("rsa", {modulusLength:2048}).privateKey.export({type:"pkcs8", format:"pem"});

// fcm: 시도 번호를 받아 응답하거나 던지는 가짜 전송, oauth: 가짜 토큰 발급
function pushHarness(t, {fcm, oauth = () => Response.json({access_token:"mock",expires_in:3600})}) {
  const {binding, sql} = db(t);
  const h = {sql, attempts:0, notes:[], failWrites:null};
  const DB = {prepare(statement) {
    const query = binding.prepare(statement);
    return {bind: (...args) => ({
      ...query.bind(...args),
      run: async () => {
        if (h.failWrites?.test(statement)) throw new Error("D1 unavailable");
        return query.bind(...args).run();
      }
    })};
  }};
  // 발급 토큰 캐시가 테스트끼리 섞이지 않게 계정을 매번 다르게 함
  const env={DB,RC_WEBHOOK_AUTH:"test",DISCORD_WEBHOOK_URL:DISCORD,FCM_SERVICE_ACCOUNT:JSON.stringify({
    private_key:PRIVATE_KEY,project_id:"demo",client_email:`${crypto.randomUUID()}@example.test`
  })};
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === DISCORD) { h.notes.push(JSON.parse(init.body).content); return new Response(null,{status:204}); }
    if (url.includes("oauth2.googleapis.com")) return oauth();
    return fcm(++h.attempts);
  });
  h.send = async (id = "event-1", type = "CANCELLATION") => {
    const res = await worker.fetch(new Request("https://pastekeyboard.com/api/revenuecat-cancel",{
      method:"POST",headers:{authorization:"test"},body:JSON.stringify({event:{
        id,type,cancel_reason:"UNSUBSCRIBE",expiration_reason:"UNSUBSCRIBE",store:"APP_STORE",
        subscriber_attributes:{fcm_token:{value:"dummy"}}
      }})
    }),env);
    return [res.status, await res.text()];
  };
  h.state = () => sql.prepare("SELECT state FROM webhook_events").get()?.state;
  h.expire = () => sql.exec("UPDATE webhook_events SET updated_at=updated_at-86400");
  return h;
}

for (const type of ["CANCELLATION", "EXPIRATION"]) {
  test(`${type}: 수락 후 응답 유실이면 바로·시간이 지난 뒤 재전달해도 다시 보내지 않는다`, async t => {
    const h = pushHarness(t, {fcm: n => { if (n === 1) throw new DOMException("timeout","TimeoutError"); return new Response("{}"); }});
    const first = await h.send("event-1", type);
    const again = await h.send("event-1", type);
    h.expire();
    const late = await h.send("event-1", type);
    assert.equal(h.attempts, 1, "푸시 전송 횟수");
    assert.deepEqual([first, again, late], [[200,"unknown"],[503,"busy"],[200,"unknown"]]);
    assert.equal(h.state(), "processing");
    assert.match(h.notes[0], /결과 불명.*확인 필요: event-1/);
    assert.doesNotMatch(h.notes[0], /보냄|실패/);
  });
}

test("전송 성공 후 완료 기록 쓰기가 실패해도 시간이 지난 뒤 다시 보내지 않는다", async t => {
  const h = pushHarness(t, {fcm: () => new Response("{}")});
  h.failWrites = /^UPDATE/;
  const first = await h.send().catch(() => "threw");
  h.failWrites = null;
  h.expire();
  const late = await h.send();
  assert.equal(h.attempts, 1, "푸시 전송 횟수");
  assert.deepEqual([first, late], [[200,"sent"],[200,"unknown"]]);
  assert.match(h.notes[0], /보냄 · 확인 필요 \(처리 기록 저장 실패\): event-1/);
});

test("전송 중 Worker 가 멈춰 남은 오래된 processing 은 다시 가져가지 않고 확인 대상으로 알린다", async t => {
  const h = pushHarness(t, {fcm: () => new Response("{}")});
  h.sql.exec("INSERT INTO webhook_events VALUES ('event-1','processing',unixepoch()-181)");
  assert.deepEqual(await h.send(), [200,"unknown"]);
  assert.equal(h.attempts, 0);
  assert.match(h.notes[0], /결과 불명.*확인 필요: event-1/);
});

test("같은 ID 를 동시에 받아도 한 번만 보낸다", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = pushHarness(t, {fcm: async () => { await gate; return new Response("{}"); }});
  const all = Array.from({length:5}, () => h.send());
  const losers = [];
  for (const p of all) p.then(r => { losers.push(r); if (losers.length === 4) release(); });
  const results = await Promise.all(all);
  assert.equal(h.attempts, 1);
  assert.equal(results.filter(([, body]) => body === "sent").length, 1);
  assert.equal(results.filter(([status, body]) => status === 503 && body === "busy").length, 4);
  assert.deepEqual(await h.send(), [200,"duplicate"]);
  assert.equal(h.attempts, 1);
});

test("게이트웨이 오류(502·504·520)는 접수 여부를 알 수 없어 다시 보내지 않는다", async t => {
  const codes = [502,504,520];
  const h = pushHarness(t, {fcm: n => new Response(null,{status:codes[n-1] ?? 200})});
  for (const code of codes) assert.deepEqual(await h.send(`event-${code}`), [200,"unknown"]);
  h.expire();
  for (const code of codes) assert.deepEqual(await h.send(`event-${code}`), [200,"unknown"]);
  assert.equal(h.attempts, codes.length);
});

test("확정 미전송(401·429·500·503)은 기록을 지우고 재전달 때 다시 보낸다", async t => {
  const codes = [401,429,500,503];
  const h = pushHarness(t, {fcm: n => new Response(null,{status:codes[n-1] ?? 200})});
  for (const code of codes) {
    assert.deepEqual(await h.send(), [503,`fcm ${code}`]);
    assert.equal(h.state(), undefined);
  }
  assert.deepEqual(await h.send(), [200,"sent"]);
  assert.deepEqual(await h.send(), [200,"duplicate"]);
  assert.equal(h.attempts, codes.length + 1);
});

test("토큰 발급 실패는 확정 미전송이라 재전달 때 보낸다", async t => {
  let issued = 0;
  const h = pushHarness(t, {
    fcm: () => new Response("{}"),
    oauth: () => { if (++issued === 1) throw new Error("timeout"); return Response.json({access_token:"mock",expires_in:3600}); }
  });
  assert.deepEqual(await h.send(), [503,"error"]);
  assert.equal(h.attempts, 0);
  assert.equal(h.state(), undefined);
  assert.deepEqual(await h.send(), [200,"sent"]);
  assert.equal(h.attempts, 1);
});

test("영구 거절(404)은 완료로 남기고 다시 보내지 않는다", async t => {
  const h = pushHarness(t, {fcm: () => new Response(null,{status:404})});
  assert.deepEqual(await h.send(), [200,"fcm 404"]);
  assert.deepEqual(await h.send(), [200,"duplicate"]);
  assert.equal(h.attempts, 1);
});

test("미전송 기록 삭제가 실패하면 보수적으로 다시 보내지 않고 확인 대상으로 남긴다", async t => {
  const h = pushHarness(t, {fcm: () => new Response(null,{status:503})});
  h.failWrites = /^DELETE/;
  assert.deepEqual(await h.send(), [503,"fcm 503"]);
  assert.match(h.notes[0], /실패 503 · 확인 필요 \(처리 기록 저장 실패\): event-1/);
  h.expire();
  assert.deepEqual(await h.send(), [200,"unknown"]);
  assert.equal(h.attempts, 1);
});
