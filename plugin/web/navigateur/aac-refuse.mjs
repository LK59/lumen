// Un AAC à PCE que le navigateur refuse en copie : le pont rouvre-t-il une fois, la piste décodée ?
//
// Chromium refuse le segment d'initialisation d'un AAC qui porte un PCE, et le moteur le sait : il y
// décode d'office. Pour voir le refus, on lui fait croire ici que la copie est acceptée (la réponse que
// sa sonde garde dans `localStorage`), ce qui est la situation d'un autre navigateur devant une forme
// de PCE qu'il ne prend pas. Le fichier lu n'est pas celui de la médiathèque : les plages que Lumen
// demande sont servies depuis CLIP, un extrait dont le son est un AAC à PCE
// (`ffmpeg -c:v copy -c:a aac -aac_pce 1 -ac 6`), et la taille annoncée par le serveur est corrigée.
// Relève des faits, en JSON ; ne juge pas.
//
//   ITEM_ID JF_URL JF_TOKEN JF_USERID JF_SERVERID  CLIP=/chemin/extrait.mkv  [BRIDGE=/chemin/lumen-jellyfin.js]
import { chromium } from "playwright-core";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

const { ITEM_ID, JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID, CLIP } = process.env;
const clipSize = statSync(CLIP).size;
const clip = openSync(CLIP, "r");

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.addInitScript(
  ([url, token, user, server]) => {
    localStorage.setItem("_deviceId2", "lumen-banc-aac");
    for (const network of ["true", "false"]) {
      localStorage.setItem(`enableautomaticbitratedetection-${network}-Video`, "false");
      localStorage.setItem(`maxbitrate-${network}-Video`, "200000000");
    }
    localStorage.setItem("jellyfin_credentials", JSON.stringify({ Servers: [{ Id: server, Name: "banc", ManualAddress: url, manualAddressOnly: true, LastConnectionMode: 2, DateLastAccessed: Date.now(), AccessToken: token, UserId: user }] }));
    // « Ce navigateur copie un PCE » : une fois, pour que le refus retenu ensuite ne soit pas effacé.
    if (!sessionStorage.getItem("banc-aac")) {
      sessionStorage.setItem("banc-aac", "1");
      localStorage.removeItem("lumen-aac-pce-refus:v1");
      localStorage.setItem("lumen-aac-pce-mse:v2", JSON.stringify({ ua: navigator.userAgent, ok: true }));
    }
  },
  [JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID]
);
if (process.env.BRIDGE) {
  const bridge = readFileSync(process.env.BRIDGE, "utf8");
  await context.route("**/lumen-jellyfin.js", (route) => route.fulfill({ contentType: "text/javascript", body: bridge }));
}
// La taille et la version que le serveur annonce : celles de l'extrait.
await context.route("**/PlaybackInfo*", async (route) => {
  const response = await route.fetch();
  const info = await response.json();
  for (const source of info.MediaSources ?? []) {
    source.Size = clipSize;
    source.ETag = "banc-aac-pce";
  }
  await route.fulfill({ response, json: info });
});
let served = 0;
await context.route(/\/Videos\/[^/]+\/stream\?static=true/, async (route) => {
  const request = route.request();
  if (/api_key=|ApiKey=/i.test(request.url())) return route.continue();
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers()["range"] ?? "");
  const from = range ? Number(range[1]) : 0;
  const to = Math.min(clipSize - 1, range && range[2] ? Number(range[2]) : clipSize - 1);
  if (from >= clipSize) return route.fulfill({ status: 416, headers: { "Content-Range": `bytes */${clipSize}` } });
  const body = Buffer.alloc(to - from + 1);
  readSync(clip, body, 0, body.length, from);
  served += 1;
  return route.fulfill({
    status: range ? 206 : 200,
    headers: { "Content-Type": "video/x-matroska", "Accept-Ranges": "bytes", "Content-Length": String(body.length), ...(range ? { "Content-Range": `bytes ${from}-${to}/${clipSize}` } : {}) },
    body: request.method() === "HEAD" ? Buffer.alloc(0) : body,
  });
});

const page = await context.newPage();
const log = [];
let hls = 0;
page.on("console", (message) => {
  if (message.text().startsWith("[Lumen]")) log.push(message.text().slice(0, 200));
});
page.on("request", (request) => {
  if (/\.m3u8|\/hls1?\//.test(request.url())) hls += 1;
});
const out = { clipBytes: clipSize };
try {
  await page.goto(`${JF_URL}/web/#/details?id=${ITEM_ID}&serverId=${JF_SERVERID}`);
  const play = page.locator(".itemDetailPage:not(.hide) .mainDetailButtons .btnPlay:not(.hide)").first();
  await play.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await play.click();
  out.playing = await page
    .waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) > 6, null, { timeout: 90_000 })
    .then(() => true)
    .catch(() => false);
  out.lumen = await page.evaluate(() => window.Lumen?.status()?.playing ?? null);
  out.audio = await page.evaluate(() => window.Lumen?.status()?.diagnostics?.["Traitement audio"] ?? null);
  out.refusalsKept = await page.evaluate(() => localStorage.getItem("lumen-aac-pce-refus:v1"));
} catch (error) {
  out.error = String(error).slice(0, 300);
}
closeSync(clip);
out.rangesServed = served;
out.reopenedDecoded = log.filter((line) => /refused this AAC track/.test(line)).length;
out.handedOver = log.some((line) => /handing over/.test(line));
out.hlsRequests = hls;
out.log = log.filter((line) => /gave up|reopen|handing|refus|playing:|declin|could not/.test(line));
console.log(JSON.stringify(out, null, 1));
await browser.close();
