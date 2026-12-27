// RevenueCat 웹훅 → 구독 해지 시 취소 설문, 구독 만료 시 재구독 안내 푸시를 보냄 (/api/revenuecat-cancel)
// 앱이 RevenueCat 속성 fcm_token·app_language 를 올려 둬야 보낼 수 있음 (2.9.3 부터 올림)
// fcm_token 이 없으면 (앱이 아직 토큰을 올리지 않은 구독자) 웹훅에 200 으로만 답하고 Discord 알림은 보내지 않음
// 환경 변수 (Cloudflare Worker에만 둠, 출력·커밋 금지)
// - RC_WEBHOOK_AUTH: RevenueCat 웹훅에 설정한 Authorization 헤더 값
// - FCM_SERVICE_ACCOUNT: FCM 발송 권한이 있는 서비스 계정 JSON (project_id, client_email, private_key)
// - DISCORD_WEBHOOK_URL: 발송 결과 알림 — 실제로 보냈거나 보내다 실패한 경우만 (없으면 생략)


const SURVEY_URL = "https://pastekeyboard.com/churn-survey/";

const COPY = {
  en: { title: "Sorry to see you go", body: "What could we have done better? Tell us in a 1-minute survey." },
  ko: { title: "구독을 해지하셨네요", body: "어떤 점이 아쉬우셨나요? 1분 설문으로 알려 주시면 더 좋은 앱으로 만들게요." },
  ja: { title: "ご利用ありがとうございました", body: "解約の理由を1分のアンケートで教えてください。アプリの改善に役立てます。" },
  th: { title: "เสียดายที่คุณยกเลิก", body: "บอกเราหน่อยว่าเราควรปรับปรุงอะไร ใช้เวลาแค่ 1 นาที" },
  es: { title: "Lamentamos que te vayas", body: "¿Qué podríamos mejorar? Cuéntanoslo en una encuesta de 1 minuto." },
  "zh-Hant": { title: "很遺憾你取消了訂閱", body: "哪裡讓你不滿意呢？花 1 分鐘填寫問卷，幫助我們改進。" },
};

// 구독 만료 → 앱 결제 화면(pastekeyboard://payment)으로 재구독 안내
const WINBACK_COPY = {
  en: { title: "Your Premium has ended", body: "Your saved phrases are all still here. Come back to Premium for unlimited saving with no ads." },
  ko: { title: "프리미엄 이용이 끝났어요", body: "저장한 문구는 그대로 있어요. 다시 구독하면 광고 없이 무제한으로 저장할 수 있어요." },
  ja: { title: "プレミアムの期間が終了しました", body: "保存したフレーズはそのまま残っています。再登録で広告なし・無制限に保存できます。" },
  th: { title: "พรีเมียมของคุณหมดอายุแล้ว", body: "ข้อความที่บันทึกไว้ยังอยู่ครบ สมัครอีกครั้งเพื่อบันทึกได้ไม่จำกัดและไม่มีโฆษณา" },
  es: { title: "Tu Premium ha terminado", body: "Tus frases guardadas siguen aquí. Vuelve a Premium para guardar sin límites y sin anuncios." },
  "zh-Hant": { title: "你的進階版已到期", body: "已儲存的文字都還在。重新訂閱即可無限儲存、免廣告。" },
};

// 설문 페이지의 normalize 와 같은 규칙 (zh-Hant 만 중국어로, 그 밖의 언어는 영어)
const normalize = (code) => {
  code = String(code || "").toLowerCase();
  if (code.startsWith("zh")) return /hant|tw|hk|mo/.test(code) ? "zh-Hant" : "en";
  code = code.split(/[-_]/)[0];
  return Object.hasOwn(COPY, code) ? code : "en";
};

const attr = (event, key) => event?.subscriber_attributes?.[key]?.value;

const encode = text => new TextEncoder().encode(text);
const base64url = input => btoa(String.fromCharCode(...(typeof input === "string" ? encode(input) : new Uint8Array(input))))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
let cached;


async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cached?.issuer === sa.client_email && cached.validUntil > now) return cached.token;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const der = atob(sa.private_key.replace(/-----[^-]+-----|\s+/g, ""));
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(der, c => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = base64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encode(`${header}.${claims}`)));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    signal: AbortSignal.timeout(10000),
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }),
  });
  if (!res.ok) throw new Error(`oauth ${res.status}`);
  const { access_token: token, expires_in: ttl } = await res.json();
  if (!token) throw new Error("Missing FCM token");
  cached = { issuer: sa.client_email, token, validUntil: now + Number(ttl || 0) - 120 };
  return token;
}

export function buildMessage(event) {
  const lang = normalize(attr(event, "app_language") || attr(event, "locale"));
  const winback = event.type === "EXPIRATION";
  const { title, body } = (winback ? WINBACK_COPY : COPY)[lang];
  let linkURL = "pastekeyboard://payment";
  if (!winback) {
    const query = new URLSearchParams({ src: "cancel_push" });
    if (lang !== "en") query.set("lang", lang);
    linkURL = `${SURVEY_URL}?${query}`;
  }
  return {
    lang,
    message: {
      token: attr(event, "fcm_token"),
      notification: { title, body },
      data: { linkURL, campaign_id: winback ? "winback_expired_auto" : "churn_survey_cancel_auto" },
      apns: { payload: { aps: { sound: "default" } } },
    },
  };
}

// 해지 설문은 직접 해지한 경우만 (결제 실패·환불·개발자 취소 제외). TEST 는 RevenueCat 의 '테스트 이벤트 보내기'
// 재구독 안내는 해지·결제 실패·가격 인상으로 만료된 경우 (환불·개발자 취소·일시정지 제외)
const WINBACK_REASONS = ["UNSUBSCRIBE", "BILLING_ERROR", "PRICE_INCREASE"];
export const shouldSend = (event) => {
  if (event?.store !== "APP_STORE") return false;
  if (event.type === "CANCELLATION") return event.cancel_reason === "UNSUBSCRIBE";
  if (event.type === "EXPIRATION") return WINBACK_REASONS.includes(event.expiration_reason);
  return false;
};

async function notifyDiscord(env, text) {
  const webhook = env.DISCORD_WEBHOOK_URL;
  if (!webhook) return;
  await fetch(webhook, {
    signal: AbortSignal.timeout(5000),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "복붙키보드 설문", allowed_mentions: { parse: [] }, content: text }),
  }).catch(() => {});
}

// FCM 이 다시 보내라고 안내하는 명시적 거절. 메시지가 접수되지 않은 것으로 봄 (확정 미전송)
const RETRYABLE = [401, 429, 500, 503];

// 전송 결과를 세 가지로 나눔
// - sent: FCM 이 접수했다고 응답
// - unsent: FCM 이 명시적으로 거절 (retry: 다시 보낼 수 있는지)
// - unknown: 응답을 못 받았거나(타임아웃·연결 끊김) 게이트웨이 오류(502·504·52x)라 접수됐을 수도 있음. 다시 보내지 않음
async function sendPush(sa, token, message) {
  let res;
  try {
    res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: "POST",
      signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    });
  } catch {
    return { outcome: "unknown", retry: false, result: "응답 없음" };
  }
  if (res.status === 401) cached = undefined;
  const result = `fcm ${res.status}`;
  if (res.ok) return { outcome: "sent", retry: false, result: "sent" };
  if (RETRYABLE.includes(res.status)) return { outcome: "unsent", retry: true, result };
  const rejected = res.status >= 400 && res.status < 500 && res.status !== 408;
  return { outcome: rejected ? "unsent" : "unknown", retry: false, result };
}

// 진행 중인 처리는 길어야 30초 안에 끝남. 이보다 오래된 processing 은 결과 불명
const IN_FLIGHT_SECONDS = 180;

// 같은 이벤트를 이미 처리했거나 처리 중이면 그 응답을, 처음이면 null 을 돌려줌
async function previousAttempt(env, id, label) {
  const row = await env.DB.prepare(`SELECT CASE WHEN state='done' THEN 'done'
      WHEN updated_at < unixepoch()-${IN_FLIGHT_SECONDS} THEN 'unknown' ELSE 'busy' END AS status
    FROM webhook_events WHERE id=?`).bind(id).first("status");
  if (!row) return null;
  if (row === "done") return new Response("duplicate");
  if (row === "busy") return new Response("busy", { status: 503 });
  await notifyDiscord(env, `${label} 이전 전송 결과 불명, 자동으로 다시 보내지 않음 · 확인 필요: ${id}`);
  return new Response("unknown");
}

export default async (req, env) => {
  if (req.method !== "POST") return new Response("method", { status: 405 });
  const auth = env.RC_WEBHOOK_AUTH;
  if (!auth || req.headers.get("authorization") !== auth) return new Response("unauthorized", { status: 401 });

  const body = await req.json().catch(() => null);
  if (!body?.event?.type) return new Response("invalid event", { status: 400 });
  const { event } = body;
  if (event?.type === "TEST") return new Response("test ok", { status: 200 });
  if (!shouldSend(event)) return new Response("skip", { status: 200 });

  const { lang, message } = buildMessage(event);
  // 앱이 아직 토큰을 올리지 않은 구독자: 보낼 수 없으므로 알림 없이 끝냄
  if (!message.token) return new Response("no token", { status: 200 });

  const where = `${event.environment === "SANDBOX" ? "[샌드박스] " : ""}${event.product_id || "-"} · ${event.country_code || "-"} · ${lang}`;
  const [what, push] = event.type === "EXPIRATION"
    ? [`구독 만료 (${event.expiration_reason})`, "재구독 안내 푸시"]
    : ["구독 해지", "설문 푸시"];

  let sa;
  try { sa = JSON.parse(env.FCM_SERVICE_ACCOUNT || "{}"); } catch {}
  if (!sa?.private_key || !sa.project_id || !sa.client_email) {
    return new Response("FCM configuration unavailable", { status: 503 });
  }

  const id = event.id;
  const seen = id && await previousAttempt(env, id, `${what} (${where}) — ${push}`);
  if (seen) return seen;

  // 토큰은 처리권을 잡기 전에 받음: 여기까지의 실패는 확정 미전송이고 기록도 남지 않아 다시 받으면 보냄
  let token;
  try {
    token = await accessToken(sa);
  } catch {
    await notifyDiscord(env, `${what} 발생 (${where}) — ${push} 실패 error`);
    return new Response("error", { status: 503 });
  }

  // 처리권은 이벤트 ID 마다 한 번만. 'processing' 은 전송을 시작했다는 기록이라 시간이 지나도 다시 가져가지 않음
  if (id) {
    const claim = await env.DB.prepare(`INSERT INTO webhook_events VALUES (?, 'processing', unixepoch())
      ON CONFLICT(id) DO NOTHING`).bind(id).run();
    if (!claim.meta.changes) return new Response("busy", { status: 503 });
  }

  const { outcome, retry, result } = await sendPush(sa, token, message);

  // 확정 미전송(재시도 가능) → 기록 삭제, 전송 확인·영구 거절 → done, 결과 불명 → processing 그대로 보존
  let recorded = true;
  if (id && outcome !== "unknown") {
    const sql = retry ? "DELETE FROM webhook_events WHERE id=? AND state='processing'"
      : "UPDATE webhook_events SET state='done', updated_at=unixepoch() WHERE id=?";
    // 기록에 실패하면 processing 이 남아 다시 보내지 않음
    try { await env.DB.prepare(sql).bind(id).run(); } catch { recorded = false; }
  }

  const status = {
    sent: "보냄",
    unsent: `실패 ${result.replace("fcm ", "")}`,
    unknown: `결과 불명 (${result}), 자동으로 다시 보내지 않음`,
  }[outcome];
  const review = id && (outcome === "unknown" || !recorded)
    ? ` · 확인 필요${recorded ? "" : " (처리 기록 저장 실패)"}: ${id}` : "";
  await notifyDiscord(env, `${what} 발생 (${where}) — ${push} ${status}${review}`);
  return new Response(outcome === "unknown" ? "unknown" : result, { status: retry ? 503 : 200 });
};
