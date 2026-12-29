// La version allégée dans le vrai jellyfin-web, derrière un lien bridé et variable (plugin installé, réglage allumé).
//
// Le navigateur passe par un relais TCP au débit réglable, sans tampon caché : un seul seau pour toutes les connexions,
// comme une vraie ligne. On relève ce que le spectateur voit — chaque arrêt de l'image, à l'image près, d'où elle s'arrête
// et où elle repart —, qui lit (Lumen, sa version allégée, ou le lecteur de jellyfin-web), et ce qui est demandé au serveur.
//
//   ITEM=id  PROFIL="0:60,30:8,110:60" (seconde:Mb/s, 0 = coupure)  GESTES="60:saut:600,80:pause:10"  DUREE=170
//   Gestes : saut (s), pause (s), rendre (Lumen donne la main à jellyfin-web, comme sur un lien trop faible ; le retour vient seul).
//   NAV=chromium|firefox|webkit   QUALITE=max|auto (le réglage de qualité de jellyfin-web : figé à 200 Mb/s, ou « auto », celui d'origine)
//   JF_URL JF_TOKEN JF_USERID JF_SERVERID DEVICE  PORT (défaut 18196)  OUT (fichier JSON du bilan)
import { writeFileSync } from "node:fs";
import net from "node:net";
import { loadavg } from "node:os";
import * as pw from "playwright-core";

const { ITEM, PROFIL = "0:60,30:8,110:60", GESTES = "", DUREE = "170", NAV = "chromium", QUALITE = "max", NOM = "", JF_URL, JF_TOKEN, JF_USERID, JF_SERVERID, DEVICE = "lumen-banc-lien", PORT = "18196", OUT } = process.env;
const target = new URL(JF_URL);
const auth = { Authorization: `MediaBrowser Token="${JF_TOKEN}"` };

let rate = Infinity;
let tokens = 0;
let passed = 0;
const waiting = new Set();
let last = performance.now();
setInterval(() => {
  // Le temps vraiment passé, et 50 ms de réserve au plus : à 100, un segment léger entier passait d'un coup, et le moteur
  // mesurait 78 Mb/s sur un lien à 20.
  const now = performance.now();
  tokens = rate === Infinity ? 1e12 : Math.min((rate / 8) * 0.05, tokens + ((rate / 8) * (now - last)) / 1000);
  last = now;
  for (const go of [...waiting]) {
    if (tokens <= 0) break;
    waiting.delete(go);
    go();
  }
}, 10);
net
  .createServer((client) => {
    const server = net.connect({ port: Number(target.port), host: target.hostname, highWaterMark: 32768 });
    let queue = null;
    const go = () => {
      if (client.destroyed) return server.destroy();
      while (queue) {
        // Moins d'un octet de jeton : attendre. En donner un quand même laissait passer 800 o/s pendant une « coupure ».
        if (tokens < 1) return waiting.add(go);
        const n = Math.min(queue.length, Math.floor(tokens));
        tokens -= n;
        passed += n;
        const ok = client.write(queue.subarray(0, n));
        queue = n < queue.length ? queue.subarray(n) : null;
        if (!ok) return client.once("drain", go);
      }
      server.resume();
    };
    server.on("data", (data) => {
      server.pause();
      queue = queue ? Buffer.concat([queue, data]) : data;
      go();
    });
    server.on("end", () => {
      const end = () => (queue ? setTimeout(end, 20) : client.end());
      end();
    });
    client.pipe(server);
    client.on("error", () => server.destroy());
    server.on("error", () => client.destroy());
    client.on("close", () => server.destroy());
  })
  .listen(Number(PORT), "127.0.0.1");
const front = `http://127.0.0.1:${PORT}`;

const browser = await pw[NAV].launch(
  NAV === "chromium" ? { args: ["--autoplay-policy=no-user-gesture-required"] } : NAV === "firefox" ? { firefoxUserPrefs: { "media.autoplay.default": 0 } } : {}
);
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
await context.addInitScript(
  ([url, token, user, server, device, auto]) => {
    localStorage.setItem("_deviceId2", device);
    if (!auto) {
      for (const network of ["true", "false"]) {
        localStorage.setItem(`enableautobitratebitrate-Video-${network}`, "false");
        localStorage.setItem(`maxbitrate-Video-${network}`, "200000000");
      }
    }
    localStorage.setItem("jellyfin_credentials", JSON.stringify({ Servers: [{ Id: server, Name: "banc", ManualAddress: url, manualAddressOnly: true, LastConnectionMode: 2, DateLastAccessed: Date.now(), AccessToken: token, UserId: user }] }));
  },
  [front, JF_TOKEN, JF_USERID, JF_SERVERID, DEVICE, QUALITE === "auto"]
);
// Le geste « rendre » n'existe que si la page se dit au banc ; le plugin pose sa propre configuration, complétée au passage.
await context.addInitScript(() => {
  let value;
  Object.defineProperty(window, "LumenConfig", { set: (config) => (value = { ...config, bench: true }), get: () => value });
});
const page = await context.newPage();
// Un spectateur au loin : sur le réseau local, jellyfin-web ne mesure pas le lien et s'annonce à 140 Mb/s.
await page.route(/\/System\/Endpoint/i, (route) => route.fulfill({ json: { IsLocal: false, IsInNetwork: false } }));
let t0 = Date.now();
const seconds = () => Math.round((Date.now() - t0) / 100) / 10;
const say = (...parts) => console.log(seconds().toFixed(1), ...parts);
const bilan = { nom: NOM, nav: NAV, profil: PROFIL, erreurs: [], paliers: [], demandes: [], passages: 0, retours: 0, charge: Math.round(loadavg()[0]) };
// Une erreur dite cinquante fois en est une : le lien tombé, chaque rapport en attente de jellyfin-web échoue à son tour.
const errorSeen = (text) => {
  const short = text.slice(0, 200);
  const known = bilan.erreurs.find((e) => e[1] === short);
  if (known) return void (known[2] += 1);
  bilan.erreurs.push([seconds(), short, 1]);
  say("ERREUR", short);
};
page.on("console", (message) => {
  const text = message.text();
  if (!text.startsWith("[Lumen]")) return;
  say(text.slice(0, 260));
  // Les phrases du pont et de la bascule : une seule est dite par changement.
  const source = /source (allégée|rechargée) ([\d.,]+) ?([kM])b\/s/.exec(text);
  if (source) bilan.paliers.push([seconds(), (Number(source[2].replace(",", ".")) * (source[3] === "k" ? 0.001 : 1)).toString(), source[1]]);
  if (/playing a lighter version/.test(text)) bilan.passages += 1;
  if (/playing the file again/.test(text)) bilan.retours += 1;
  if (/gave up|handing over|reopen|declined|could not|refuses|impossible|en échec/.test(text)) errorSeen(text);
});
page.on("pageerror", (error) => errorSeen(`page : ${error}`));
const seen = { light: 0, tokenInUrl: 0, stops: 0 };
bilan.requetesPerdues = {};
page.on("requestfailed", (request) => {
  const path = new URL(request.url()).pathname.replace(/[0-9a-f-]{32,}/gi, "{id}").replace(/\d+\.(mp4|ts)$/, "{n}.$1");
  const key = `${request.method()} ${path} ${request.failure()?.errorText ?? ""}`;
  bilan.requetesPerdues[key] ??= [seconds(), 0];
  bilan.requetesPerdues[key][1] += 1;
});
page.on("request", (request) => {
  const url = new URL(request.url());
  if (/\/hls1?\//i.test(url.pathname)) seen.light += 1;
  if (request.method() === "DELETE" && /ActiveEncodings/.test(url.pathname)) seen.stops += 1;
  if (/^\/videos\//i.test(url.pathname) && /[?&]api_?key=/i.test(url.search)) seen.tokenInUrl += 1;
});
// Chaque négociation : le débit plafond annoncé, d'où, et ce que le serveur a promis. Celles de Lumen (la version allégée)
// n'annoncent aucune lecture directe ; les autres sont de jellyfin-web.
page.on("response", async (response) => {
  if (!/\/PlaybackInfo/i.test(response.url())) return;
  const at = seconds();
  try {
    const asked = response.request().postDataJSON() ?? {};
    const source = (await response.json()).MediaSources?.[0];
    const url = source?.TranscodingUrl ? new URL(source.TranscodingUrl, front) : null;
    const query = new URL(response.url()).searchParams;
    const get = (name) => asked[name] ?? query.get(name) ?? query.get(name[0].toLowerCase() + name.slice(1));
    const entry = {
      t: at,
      par: asked.DeviceProfile?.DirectPlayProfiles?.length === 0 ? "lumen-allégée" : "jellyfin-web",
      plafondMbps: Number(get("MaxStreamingBitrate") ?? 0) / 1e6,
      depuisS: Math.round(Number(get("StartTimeTicks") ?? 0) / 1e7),
      reponse: url ? "transcodage" : "direct",
      ...(url ? { video: Number(url.searchParams.get("VideoBitrate")) / 1e6, son: `${url.searchParams.get("AudioCodec")} ${Number(url.searchParams.get("AudioBitrate")) / 1e3} kb/s` } : {}),
    };
    bilan.demandes.push(entry);
    say("NÉGOCIATION", JSON.stringify(entry));
  } catch {
    say("NÉGOCIATION sans réponse lisible");
  }
});

await page.goto(`${front}/web/#/details?id=${ITEM}&serverId=${JF_SERVERID}`);
const play = page.locator(".itemDetailPage:not(.hide) .mainDetailButtons .btnPlay:not(.hide)").first();
await play.waitFor({ state: "visible", timeout: 60_000 });
await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});

const profile = PROFIL.split(",").map((step) => step.split(":").map(Number));
const gestures = GESTES ? GESTES.split(",").map((g) => g.split(":")).map(([s, kind, v]) => ({ s: Number(s), kind, v: Number(v) })) : [];
rate = profile[0][1] * 1e6;
await page.evaluate(() => {
  // L'horloge des images traverse tout : un changement de source, une pause posée par le lecteur, un nouvel élément.
  // Remise à zéro sur « pause » ou « play », elle ne voyait pas l'arrêt d'un passage au lecteur de jellyfin-web, le plus long.
  const w = (window.__banc = { depart: null, gels: [], sauts: [], images: 0, dernier: null, pause: false, saut: null });
  let known = null;
  const look = () => {
    const video = document.querySelector("video");
    if (video && video !== known) {
      known = video;
      video.addEventListener("seeking", () => {
        if (w.gesteSaut) w.saut ??= performance.now();
        w.gesteSaut = false;
      });
      const frame = (now, meta) => {
        if (video !== known) return;
        w.images += 1;
        w.depart ??= now;
        if (w.saut !== null) {
          if (!video.seeking) {
            w.sauts.push([Math.round(meta.mediaTime), Math.round(now - w.saut)]);
            w.saut = null;
          }
        } else if (w.dernier && !w.pause && now - w.dernier[0] > 250) {
          w.gels.push({ a: w.dernier[0], ms: Math.round(now - w.dernier[0]), de: +w.dernier[1].toFixed(1), vers: +meta.mediaTime.toFixed(1) });
        }
        w.dernier = [now, meta.mediaTime];
        w.pause = false;
        video.requestVideoFrameCallback(frame);
      };
      video.requestVideoFrameCallback(frame);
    }
    setTimeout(look, 50);
  };
  look();
  // L'horloge du film, à part des images : en 4K, ce navigateur décode au processeur et saute des images alors que le film
  // avance. L'image dit alors ce que vaut la machine du banc, l'horloge ce que vaut le lien.
  w.horloge = 0;
  w.horlogeMax = 0;
  let clock = null;
  setInterval(() => {
    const now = performance.now();
    const position = known?.currentTime ?? 0;
    if (w.depart === null || w.pause || w.saut !== null || clock === null || position !== clock.position) clock = { position, now, counted: 0 };
    else if (now - clock.now > 250) {
      w.horloge += now - clock.now - clock.counted;
      clock.counted = now - clock.now;
      w.horlogeMax = Math.max(w.horlogeMax, clock.counted);
    }
  }, 100);
});
t0 = Date.now();
const pageStart = await page.evaluate(() => performance.now());
await play.click();
const handedOver = () => bilan.demandes.some((d) => d.par === "jellyfin-web" && d.reponse === "transcodage");
/** Le réglage de qualité que jellyfin-web garde pour ce spectateur : aucun aller-retour entre lecteurs ne doit y toucher. */
const savedQuality = () => page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([key]) => /^(enableautobitratebitrate|maxbitrate)-Video/.test(key)).sort()));
/** Le temps passé dans chaque état : qui lit, et quelle image. */
const states = [];
let nextSay = 0;
let lastLook = Date.now();
const DURATION = Number(DUREE);
while ((Date.now() - t0) / 1000 < DURATION) {
  const now = (Date.now() - t0) / 1000;
  while (profile.length && profile[0][0] <= now) {
    rate = profile.shift()[1] * 1e6;
    say(`=== LIEN ${rate / 1e6} Mb/s (${(passed / 1e6).toFixed(1)} Mo passés)`);
  }
  while (gestures.length && gestures[0].s <= now) {
    const { kind, v } = gestures.shift();
    bilan.reglage ??= [await savedQuality()];
    say(`=== GESTE ${kind} ${v}`);
    // Par le lecteur de jellyfin-web, comme sa barre : l'élément seul ne passerait pas par le moteur.
    if (kind === "pause") {
      await page.evaluate(() => ((window.__banc.pause = true), document.querySelector("video")?.pause()));
      setTimeout(() => void page.evaluate(() => ((window.__banc.pause = true), document.querySelector("video")?.play())).catch(() => {}), v * 1000);
    }
    // `v` : l'index Jellyfin de la piste, comme le menu de jellyfin-web le donne au lecteur.
    if (kind === "piste") await page.evaluate((index) => window.Lumen.setAudio(index), v);
    if (kind === "rendre") await page.evaluate(() => window.Lumen.leaveForLink());
    if (kind === "saut") {
      await page.mouse.move(600, 300);
      await page.mouse.move(640, 360);
      await page.evaluate((to) => {
        window.__banc.gesteSaut = true;
        const slider = document.querySelector(".videoOsdBottom .osdPositionSlider");
        slider.value = (to / document.querySelector("video").duration) * 100;
        slider.dispatchEvent(new Event("change", { bubbles: true }));
      }, v);
    }
  }
  const s = await page.evaluate(() => {
    const v = document.querySelector("video");
    const status = window.Lumen?.status();
    const dialog = [...document.querySelectorAll(".dialogContainer .dialog")].map((d) => d.innerText.trim()).filter(Boolean)[0] ?? null;
    if (!v) return { dialog };
    let ahead = 0;
    try {
      for (let i = 0; i < v.buffered.length; i += 1) if (v.buffered.start(i) <= v.currentTime + 0.1) ahead = v.buffered.end(i) - v.currentTime;
    } catch {
      // WebKit lève ici quand la source vient de se fermer sur une erreur : c'est ce qu'on mesure, pas une raison d'arrêter.
    }
    return { dialog, trait: !!document.querySelector(".lumenTrackWait"), t: v.currentTime, ahead, size: `${v.videoWidth}x${v.videoHeight}`, reader: status?.playing ? (status.source ?? "original") : null, paused: v.paused, error: v.error?.message || v.error?.code || null };
  });
  // Le trait d'attente d'une piste son choisie : quand il paraît, quand il s'en va.
  if ((s.trait ?? false) !== (globalThis.trait ?? false)) say(`=== TRAIT ${(globalThis.trait = s.trait ?? false) ? "paraît" : "ôté"}`);
  // Lumen fermé sans que jellyfin-web ait renégocié : il se rouvre (`rebuild`), ce n'est pas encore l'autre lecteur.
  const key = s.t === undefined ? "aucun lecteur" : `${s.reader ?? (handedOver() ? "jellyfin-web" : "lumen fermé")} ${s.size}`;
  const tick = Date.now();
  if (states.at(-1)?.key !== key) states.push({ key, depuis: seconds(), s: 0 });
  states.at(-1).s += (tick - lastLook) / 1000;
  lastLook = tick;
  if (s.dialog && s.dialog !== bilan.dialogue) {
    bilan.dialogue = s.dialog;
    errorSeen(`message à l'écran : ${s.dialog.replace(/\s+/g, " ")}`);
  }
  if (now >= nextSay) {
    nextSay = now + 10;
    say(s.t === undefined ? "aucun lecteur" : `${s.t.toFixed(0)} s, avance ${s.ahead.toFixed(0)}, ${key}${s.paused ? ", en pause" : ""}${s.error ? `, erreur ${s.error}` : ""}`);
  }
  await page.waitForTimeout(200);
}
const seenByPage = await page.evaluate(() => {
  const w = window.__banc;
  const now = performance.now();
  // Un arrêt encore en cours à la fin compte lui aussi.
  if (w.dernier && !w.pause && now - w.dernier[0] > 1000) w.gels.push({ a: w.dernier[0], ms: Math.round(now - w.dernier[0]), de: +w.dernier[1].toFixed(1), vers: null });
  return w;
});
if (bilan.reglage) bilan.reglage.push(await savedQuality());
bilan.etapes = await page.evaluate(() => window.Lumen?.status()?.steps ?? null);
const session = (await (await fetch(`${JF_URL}/Sessions`, { headers: auth })).json()).find((s) => s.DeviceId === DEVICE);
const total = (list) => Math.round(list.reduce((sum, g) => sum + g.ms, 0) / 100) / 10;
// Sous une seconde, un arrêt est un à-coup (un raccord) : compté à part, il ne se confond pas avec un film figé.
const long = seenByPage.gels.filter((g) => g.ms >= 1000);
Object.assign(bilan, {
  departS: seenByPage.depart === null ? null : Math.round((seenByPage.depart - pageStart) / 100) / 10,
  figeS: total(seenByPage.gels),
  plusLongS: Math.round(Math.max(0, ...seenByPage.gels.map((g) => g.ms)) / 100) / 10,
  horlogeFigeeS: Math.round(seenByPage.horloge / 100) / 10,
  horlogeMaxS: Math.round(seenByPage.horlogeMax / 100) / 10,
  arrets: long.map((g) => ({ t: Math.round((g.a - pageStart) / 100) / 10, s: Math.round(g.ms / 100) / 10, de: g.de, vers: g.vers })),
  aCoups: seenByPage.gels.length - long.length,
  sauts: seenByPage.sauts,
  filmS: seenByPage.dernier ? Math.round(seenByPage.dernier[1]) : 0,
  etats: states.map((e) => ({ ...e, s: Math.round(e.s) })),
  lecteur: handedOver() ? "jellyfin-web" : seenByPage.depart === null ? "rien" : "lumen",
  methode: session?.PlayState?.PlayMethod ?? null,
  segments: seen.light,
  jetonDansUneAdresse: seen.tokenInUrl,
  mo: Math.round(passed / 1e6),
});
rate = Infinity;
// Le journal du moteur, pour comprendre un tour raté sans avoir à le rejouer.
if (OUT) writeFileSync(OUT.replace(/\.json$/, ".trace.txt"), await page.evaluate(() => window.Lumen?.trace() ?? "").catch(() => ""));
await page.goBack().catch(() => {});
await page.waitForTimeout(3000);
bilan.arretsDencodage = seen.stops;
console.log("BILAN", JSON.stringify(bilan));
if (OUT) writeFileSync(OUT, JSON.stringify(bilan, null, 1));
process.exit(0);
