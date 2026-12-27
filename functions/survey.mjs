const LABELS = {
  usage: {
    selling: "판매·고객 응대",
    work: "업무 메시지·메일",
    personal: "개인 정보 입력",
    social: "SNS 글·댓글",
    other: "기타",
  },
  reason: {
    no_ads: "광고 제거",
    unlimited: "무제한 저장",
    folders: "폴더 추가",
    alias: "별명",
    support_dev: "개발자 응원",
    other: "기타",
  },
  date_feature: {
    often: "자주 씀",
    tried: "몇 번 써봄",
    not_yet: "아직 안 씀",
    unaware: "몰랐음",
  },
  feature: {
    image_paste: "📷 이미지 붙여넣기",
    sync: "🔄 기기 간 동기화",
    lock_folder: "🔒 Face ID 잠금 폴더",
    auto_date: "📅 날짜·시간 자동 입력",
    keyboard_search: "🔍 키보드 검색",
    other: "기타",
  },
  churn_reason: {
    price: "💸 가격 부담",
    not_often: "자주 안 씀",
    missing_feature: "필요한 기능 없음",
    bug: "🐞 오류·불편",
    trial_charge: "체험만 하려다 결제됨",
    switched: "다른 앱으로 바꿈",
    other: "기타",
  },
  comeback: {
    discount: "할인·낮은 가격",
    feature: "필요한 기능",
    bug_fix: "문제 해결",
    nothing: "없음",
  },
};

const clip = (value, max) => {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const featureText = (d) => {
  const feature = LABELS.feature[d.feature] ?? d.feature ?? "-";
  return d.feature === "other" && d.feature_other ? `${feature}: ${clip(d.feature_other, 200)}` : feature;
};

const premiumMessage = (d) => {
  const keep = Number(d.keep) || 0;
  return {
    title: "새 프리미엄 설문 응답",
    fields: [
      { name: "원하는 기능", value: featureText(d) || "-", inline: false },
      { name: "유지 가능성", value: keep ? `${"★".repeat(keep)}${"☆".repeat(5 - keep)} (${keep}/5)` : "-", inline: true },
      { name: "용도", value: LABELS.usage[d.usage] ?? d.usage ?? "-", inline: true },
      { name: "구독 이유", value: LABELS.reason[d.reason] ?? d.reason ?? "-", inline: true },
      { name: "📅 날짜·시간 자동 입력", value: LABELS.date_feature[d.date_feature] ?? d.date_feature ?? "-", inline: true },
    ],
  };
};

const churnMessage = (d) => {
  const reason = LABELS.churn_reason[d.reason] ?? d.reason ?? "-";
  return {
    title: "새 구독 취소 설문 응답",
    fields: [
      { name: "취소 이유", value: d.reason === "other" && d.reason_other ? `${reason}: ${clip(d.reason_other, 200)}` : reason, inline: false },
      { name: "다시 구독할 조건", value: LABELS.comeback[d.comeback] ?? d.comeback ?? "-", inline: true },
      { name: "용도", value: LABELS.usage[d.usage] ?? d.usage ?? "-", inline: true },
      { name: "원하는 기능", value: featureText(d) || "-", inline: false },
    ],
  };
};

async function notify(webhook, payload) {
  const d = payload.data;
  const { title, fields } = payload.form_name === "premium-survey" ? premiumMessage(d) : churnMessage(d);
  if (d.comment) fields.push({ name: "의견", value: clip(d.comment, 1000), inline: false });
  if (d.email) fields.push({ name: "인터뷰 가능 이메일", value: clip(d.email, 200), inline: false });

  const res = await fetch(webhook, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "복붙키보드 설문",
      allowed_mentions: { parse: [] },
      embeds: [{
        title,
        color: 0x26b8d6,
        fields,
        footer: { text: `언어 ${d.lang || "-"} · 유입 ${d.src || "-"}` },
        timestamp: payload.created_at || new Date().toISOString(),
      }],
    }),
  });
  if (!res.ok) throw new Error("Discord rejected survey notification");
}

const forms = {
  "premium-survey": { usage: "usage", reason: "reason", feature: "feature", date_feature: "date_feature" },
  "churn-survey": { usage: "usage", reason: "churn_reason", feature: "feature", comeback: "comeback" },
};
function parseSurvey(fields) {
  const form = fields.get("form-name");
  if (!Object.hasOwn(forms, form)) return null;
  const data = {};
  for (const [name, choices] of Object.entries(forms[form])) {
    const value = fields.get(name);
    if (!Object.hasOwn(LABELS[choices], value)) return null;
    data[name] = value;
  }
  if (form === "premium-survey") {
    data.keep = fields.get("keep");
    if (!/^[1-5]$/.test(data.keep)) return null;
  }
  for (const [name, limit] of Object.entries({ comment: 2000, email: 200, feature_other: 200, reason_other: 200, src: 60 })) {
    const value = fields.get(name)?.trim();
    if (value && value.length > limit) return null;
    if (value && (!name.endsWith("_other") || data[name.split("_")[0]] === "other")) data[name] = value;
  }
  data.lang = fields.get("lang") || "en";
  if (!["ko", "en", "ja", "es", "th", "zh-Hant"].includes(data.lang)) return null;
  return { form_name: form, created_at: new Date().toISOString(), data };
}

export async function handleSurvey(req, env) {
  const reply = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
  if (req.method !== "POST") return reply(405);
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return reply(403);
  if (req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return reply(415);
  if (Number(req.headers.get("content-length")) > 32768) return reply(413);
  const body = await req.text();
  if (new TextEncoder().encode(body).length > 32768) return reply(413);
  const fields = new URLSearchParams(body);
  if (fields.get("bot-field")) return reply(204);
  const payload = parseSurvey(fields);
  if (!payload) return reply(400);

  const webhook = env.DISCORD_WEBHOOK_URL;
  if (!webhook || !env.DB) return reply(503);
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare("INSERT INTO surveys (id, form_name, created_at, data) VALUES (?, ?, ?, ?)")
      .bind(id, payload.form_name, payload.created_at, JSON.stringify(payload.data)).run();
  } catch {
    return reply(503);
  }
  let delivery = "sent";
  try {
    await notify(webhook, payload);
  } catch {
    delivery = "failed";
    console.error("Survey saved but Discord delivery failed", id);
  }
  // A delivery error must never ask the customer to submit the same survey again.
  await env.DB.prepare("UPDATE surveys SET delivery = ? WHERE id = ?")
    .bind(delivery, id).run().catch(() => console.error("Survey status unavailable", id));
  return reply(204);
}
