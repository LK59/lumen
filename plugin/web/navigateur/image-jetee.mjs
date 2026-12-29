// L'image HEVC acceptée puis jetée par le navigateur (Firefox pour Mac jusqu'à la 163, `image-not-kept`) : que fait le pont ?
//
// Le défaut est rejoué dans la page : dès `armed`, chaque segment d'image envoyé à un tampon HEVC y est remplacé par le segment
// d'initialisation du même tampon. L'envoi réussit, le tampon reste vide, le son avance. Tout tampon HEVC est touché, celui de
// hls.js aussi : si Jellyfin recopiait la même image, la reprise échouerait ici comme chez le spectateur.
// Relève des faits, en JSON ; ne juge pas.
//
//   ITEM_ID JF_URL JF_TOKEN JF_USERID JF_SERVERID  [ENGINE=firefox] [SEEK=0.5] [OLD=/chemin/Lumen_x/web]
// OLD : le dossier `web` d'une autre version du plugin, servi en entier (le moteur est dans ses propres fichiers).
import * as playwright from "playwright-core";
import { readdirSync, readFileSync } from "node:fs";

const { ITEM_ID, JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID, ENGINE = "firefox" } = process.env;
// DEFECT=0 : le même parcours sans le défaut, où rien ne doit se déclencher.
const DEFECT = process.env.DEFECT !== "0";
const browser = await playwright[ENGINE].launch(ENGINE === "firefox" ? { firefoxUserPrefs: { "media.autoplay.default": 0 } } : { args: ["--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.addInitScript(
  ([url, token, user, server]) => {
    localStorage.setItem("_deviceId2", "lumen-banc-image");
    for (const network of ["true", "false"]) {
      localStorage.setItem(`enableautomaticbitratedetection-${network}-Video`, "false");
      localStorage.setItem(`maxbitrate-${network}-Video`, "200000000");
    }
    localStorage.setItem("jellyfin_credentials", JSON.stringify({ Servers: [{ Id: server, Name: "banc", ManualAddress: url, manualAddressOnly: true, LastConnectionMode: 2, DateLastAccessed: Date.now(), AccessToken: token, UserId: user }] }));
    window.discarded = 0;
    window.buffersMade = [];
    const inits = new WeakMap();
    const add = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (type) {
      const buffer = add.call(this, type);
      window.buffersMade.push(type);
      if (/hvc1|hev1/.test(type)) inits.set(buffer, null);
      return buffer;
    };
    const append = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      if (!inits.has(this)) return append.call(this, data);
      const bytes = new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
      if (String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") inits.set(this, bytes.slice());
      else if (window.armed && inits.get(this)) {
        window.discarded += 1;
        return append.call(this, inits.get(this));
      }
      return append.call(this, data);
    };
  },
  [JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID]
);
const { OLD } = process.env;
const served = [];
if (OLD) {
  const names = readdirSync(OLD);
  await context.route(/\.m?js(\?|$)/, (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop();
    // Un fichier de Lumen que cette version n'a pas : une erreur, jamais celui du serveur en silence.
    if (!names.includes(name)) return /^lumen-/.test(name) ? route.abort() : route.continue();
    served.push(name);
    return route.fulfill({ contentType: "text/javascript", body: readFileSync(`${OLD}/${name}`) });
  });
}
const page = await context.newPage();
const log = [];
const lists = [];
const asked = [];
page.on("console", (message) => message.text().startsWith("[Lumen]") && log.push(message.text().slice(0, 220)));
page.on("request", (request) => {
  if (!/\/PlaybackInfo/.test(request.url()) || request.method() !== "POST") return;
  const all = { ...Object.fromEntries(new URL(request.url()).searchParams), ...(request.postDataJSON() ?? {}) };
  asked.push(Object.fromEntries(["EnableDirectPlay", "EnableDirectStream", "AllowVideoStreamCopy", "AllowAudioStreamCopy"].map((k) => [k, all[k] ?? null])));
});
page.on("request", (request) => /master\.m3u8/.test(request.url()) && lists.push(new URL(request.url()).searchParams));
const out = { engine: ENGINE };
try {
  await page.goto(`${JF_URL}/web/#/details?id=${ITEM_ID}&serverId=${JF_SERVERID}`);
  const play = page.locator(".itemDetailPage:not(.hide) .mainDetailButtons .btnPlay:not(.hide)").first();
  await play.waitFor({ state: "visible", timeout: 60_000 });
  await page.waitForLoadState("networkidle").catch(() => {});
  await play.click();
  await page.waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) > 2, null, { timeout: 90_000 });
  out.lumenBefore = await page.evaluate(() => window.Lumen?.status()?.playing ?? null);
  await page.mouse.move(600, 300);
  await page.mouse.move(640, 360);
  await page.waitForSelector(".osdPositionSlider", { state: "attached", timeout: 15_000 });
  const wanted = await page.evaluate(({ part, ...rest }) => {
    window.armed = rest.defect;
    const slider = document.querySelector(".osdPositionSlider");
    slider.value = String(part * 100);
    slider.dispatchEvent(new Event("change", { bubbles: true }));
    return document.querySelector("video").duration * part;
  }, { part: Number(process.env.SEEK ?? 0.5), defect: DEFECT });
  const startedAt = Date.now();
  out.handedOver = await page.waitForFunction(() => window.Lumen?.status()?.playing === false, null, { timeout: DEFECT ? 45_000 : 20_000 }).then(() => true, () => false);
  out.handedOverAfterMs = Date.now() - startedAt;
  out.wanted = Math.round(wanted);
  out.playsAgain = await page
    .waitForFunction((t) => { const v = document.querySelector("video"); return v && v.currentTime > t + 6 && v.videoWidth > 0; }, wanted, { timeout: 90_000 })
    .then(() => true, () => false);
  out.playsAgainAfterMs = Date.now() - startedAt;
} catch (error) {
  out.error = String(error).slice(0, 300);
}
out.at = await page.evaluate(() => Math.round(document.querySelector("video")?.currentTime ?? -1));
out.discarded = await page.evaluate(() => window.discarded);
out.buffers = await page.evaluate(() => window.buffersMade);
out.lists = lists.map((q) => Object.fromEntries([...q].filter(([k]) => /copy|VideoCodec$|Reasons/i.test(k))));
out.asked = asked;
if (OLD) out.served = served;
out.log = log.filter((line) => /gave up|reopen|handing|playing/.test(line));
console.log(JSON.stringify(out, null, 1));
await browser.close();
