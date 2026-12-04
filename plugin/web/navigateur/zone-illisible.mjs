// Un passage abîmé dans le fichier : que fait le pont quand le moteur le nomme ?
//
// Le fichier du serveur est intact ; ce sont les octets reçus par le moteur qui sont abîmés ici, à la
// volée : ZONE_KIB kibioctets de zéros à la fraction ZONE_AT du fichier, dans les réponses aux plages
// que Lumen demande (les siennes portent `static=true` sans clé dans l'adresse ; celles de jellyfin-web
// passent telles quelles, et ffmpeg lit le vrai fichier). Le film est lancé un peu avant la zone.
// Relève des faits, en JSON ; ne juge pas :
//   - `reopened` : combien de fois le pont a rouvert le fichier (attendu : 0, il rend la main tout de suite) ;
//   - `handedOver`, `lumenAfter`, `crossed` : la main rendue, et jellyfin-web qui joue au-delà de la zone.
//
//   ITEM_ID JF_URL JF_TOKEN JF_USERID JF_SERVERID  [ZONE_AT=0.02] [ZONE_KIB=256] [BRIDGE=/chemin/lumen-jellyfin.js]
// BRIDGE : un autre script de pont à la place de celui du serveur, pour comparer avec une version passée.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";

const { ITEM_ID, JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID } = process.env;
const ZONE_AT = Number(process.env.ZONE_AT ?? 0.02);
const ZONE_BYTES = Number(process.env.ZONE_KIB ?? 256) * 1024;
const auth = { Authorization: `MediaBrowser Token="${JF_TOKEN}"` };
const item = await (await fetch(`${JF_URL}/Items/${ITEM_ID}?userId=${JF_USERID}`, { headers: auth })).json();
const size = item.MediaSources[0].Size;
const seconds = item.MediaSources[0].RunTimeTicks / 1e7;
const zoneStart = Math.floor(size * ZONE_AT);
const zoneEnd = zoneStart + ZONE_BYTES;

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.addInitScript(
  ([url, token, user, server]) => {
    localStorage.setItem("_deviceId2", "lumen-banc-zone");
    for (const network of ["true", "false"]) {
      localStorage.setItem(`enableautomaticbitratedetection-${network}-Video`, "false");
      localStorage.setItem(`maxbitrate-${network}-Video`, "200000000");
    }
    localStorage.setItem("jellyfin_credentials", JSON.stringify({ Servers: [{ Id: server, Name: "banc", ManualAddress: url, manualAddressOnly: true, LastConnectionMode: 2, DateLastAccessed: Date.now(), AccessToken: token, UserId: user }] }));
  },
  [JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID]
);
if (process.env.BRIDGE) {
  const bridge = readFileSync(process.env.BRIDGE, "utf8");
  await context.route("**/lumen-jellyfin.js", (route) => route.fulfill({ contentType: "text/javascript", body: bridge }));
}
let damaged = 0;
await context.route(/\/Videos\/[^/]+\/stream\?static=true/, async (route) => {
  const request = route.request();
  if (/api_key=|ApiKey=/i.test(request.url())) return route.continue();
  const response = await route.fetch();
  const range = /bytes (\d+)-(\d+)\//.exec(response.headers()["content-range"] ?? "");
  if (!range) return route.fulfill({ response });
  const [from, to] = [Number(range[1]), Number(range[2])];
  if (to < zoneStart || from >= zoneEnd) return route.fulfill({ response });
  const body = Buffer.from(await response.body());
  body.fill(0, Math.max(0, zoneStart - from), Math.min(body.length, zoneEnd - from));
  damaged += 1;
  return route.fulfill({ response, body });
});

const page = await context.newPage();
const log = [];
let hls = 0;
page.on("console", (message) => {
  if (message.text().startsWith("[Lumen]")) log.push(message.text().slice(0, 160));
});
page.on("request", (request) => {
  if (/\.m3u8|\/hls1?\//.test(request.url())) hls += 1;
});
const out = { zoneAtSeconds: Math.round(seconds * ZONE_AT), zoneBytes: [zoneStart, zoneEnd] };
try {
  await page.goto(`${JF_URL}/web/#/details?id=${ITEM_ID}&serverId=${JF_SERVERID}`);
  const play = page.locator(".itemDetailPage:not(.hide) .mainDetailButtons .btnPlay:not(.hide)").first();
  await play.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await play.click();
  await page.waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) > 2, null, { timeout: 90_000 });
  out.lumenBefore = await page.evaluate(() => window.Lumen?.status()?.playing ?? null);
  // Un peu avant la zone (la position en octets n'est qu'à peu près celle en secondes).
  const duration = await page.evaluate(() => document.querySelector("video").duration);
  const before = Math.max(5, seconds * ZONE_AT - 40);
  await page.mouse.move(600, 300);
  await page.mouse.move(640, 360);
  await page.waitForSelector(".osdPositionSlider", { state: "attached", timeout: 15_000 });
  await page.evaluate((percent) => {
    const slider = document.querySelector(".osdPositionSlider");
    slider.value = String(percent);
    slider.dispatchEvent(new Event("change", { bubbles: true }));
  }, (before / duration) * 100);
  const startedAt = Date.now();
  // Jusqu'à ce que le pont rende la main, ou deux minutes.
  await page.waitForFunction(() => window.Lumen?.status()?.playing === false, null, { timeout: 120_000 }).catch(() => {});
  out.handedOverAfterMs = Date.now() - startedAt;
  out.lumenAfter = await page.evaluate(() => window.Lumen?.status()?.playing ?? null);
  out.positionAtHandover = await page.evaluate(() => Math.round(document.querySelector("video")?.currentTime ?? -1));
  // jellyfin-web joue-t-il au-delà de la zone ?
  const target = seconds * ZONE_AT + 25;
  out.crossed = await page
    .waitForFunction((t) => (document.querySelector("video")?.currentTime ?? 0) > t, target, { timeout: 120_000 })
    .then(() => true)
    .catch(() => false);
  out.positionAtEnd = await page.evaluate(() => Math.round(document.querySelector("video")?.currentTime ?? -1));
} catch (error) {
  out.error = String(error).slice(0, 300);
}
out.damagedResponses = damaged;
out.reopened = log.filter((line) => /reopening \(/.test(line)).length;
out.handedOver = log.some((line) => /handing over/.test(line));
out.hlsRequests = hls;
out.log = log.filter((line) => /gave up|reopen|handing|unreadable|refus|playing:/.test(line));
console.log(JSON.stringify(out, null, 1));
await browser.close();
