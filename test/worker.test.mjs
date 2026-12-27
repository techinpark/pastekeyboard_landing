import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.mjs";

test("language routing keeps the query string and www redirects to apex", async () => {
  for (const [input, output] of [["ko-KR,ko;q=.9","ko"],["ja","ja"],["th","th"],["es","es"],["fr","en"]]) {
    const response = await worker.fetch(new Request("https://pastekeyboard.com/?abc=1", {headers:{"accept-language":input}}), {});
    assert.equal(response.headers.get("location"), "/" + output + "/?abc=1");
  }
  const r = await worker.fetch(new Request("https://www.pastekeyboard.com/ko/?s=1"), {});
  assert.equal(r.headers.get("location"),"https://pastekeyboard.com/ko/?s=1");
});

test("current and cached URLs reach the same handlers without contacting external providers", async () => {
  for (const path of ["/survey/","/churn-survey/","/api/survey"]) {
    const req = new Request("https://pastekeyboard.com"+path, {method:"POST",body:new URLSearchParams({"bot-field":"spam"})});
    assert.equal((await worker.fetch(req, {})).status,204);
  }
  for (const path of ["/.netlify/functions/revenuecat-cancel","/api/revenuecat-cancel"]) {
    const req = new Request("https://pastekeyboard.com"+path,{method:"POST",headers:{authorization:"test"},body:JSON.stringify({event:{type:"TEST"}})});
    assert.equal(await (await worker.fetch(req, {RC_WEBHOOK_AUTH:"test"})).text(),"test ok");
  }
});
