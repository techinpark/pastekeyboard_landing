import { handleSurvey } from "./functions/survey.mjs";
import revenuecat from "./functions/revenuecat-cancel.mjs";

const languages = new Set(["ko","en","es","th","ja"]);
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.hostname === "www.pastekeyboard.com") {
      url.hostname = "pastekeyboard.com";
      return Response.redirect(url.toString(), 308);
    }
    const path = url.pathname;
    if (path === "/") {
      const first = req.headers.get("accept-language")?.toLowerCase().split(/[-,;]/)[0];
      const lang = languages.has(first) ? first : "en";
      return new Response(null, {status: 302, headers: {
        Location: "/" + lang + "/" + url.search,
        Vary: "Accept-Language", "Cache-Control": "private, no-store"
      }});
    }
    if (path === "/api/revenuecat-cancel" || path === "/.netlify/functions/revenuecat-cancel") {
      return revenuecat(req, env);
    }
    if (path === "/api/survey" || (req.method === "POST" && ["/survey/", "/churn-survey/"].includes(path))) {
      return handleSurvey(req, env);
    }
    return env.ASSETS.fetch(req);
  }
};
