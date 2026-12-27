// Only explicitly public assets may enter the Workers static asset directory.
import { cpSync, rmSync, mkdirSync } from "node:fs";
rmSync("public", { recursive: true, force: true });
mkdirSync("public");
for (const path of [
  "404.html", "index.html", "app-ads.txt", "privacy.html", "support.hml", "sitemap.xml",
  "robots.txt", "assets", "og", "en", "ko", "th", "es", "ja", "feedback", "survey", "churn-survey", "_headers"
]) cpSync(path, "public/" + path, { recursive: true });
