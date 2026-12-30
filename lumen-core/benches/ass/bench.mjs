// Le banc des sous-titres ASS avec leur style, dans de vrais navigateurs (Playwright) : rendu comparé à ffmpeg/libass,
// synchronisation image par image, saut, pause, vitesse, taille, densité d'écran, recadrage, plein écran, changement de
// piste son, destruction, repli, coût, et rien de téléchargé quand l'option est éteinte. Voir benches/ass/README.md.
//
//   docker run --rm --name lumen-ass-bench --cpus 4 --shm-size 1g --user "$(id -u):$(id -g)" -e HOME=/tmp \
//     -v "$PWD":/app:ro -v <médias>:/media:ro -v <sorties>:/out -w /app -e PROFILE=chromium -e STAGES=all \
//     mcr.microsoft.com/playwright:v1.66.1-noble node benches/ass/bench.mjs
//
// Les médias viennent de `make-media.sh`. Une ligne JSON par mesure dans /out/<profil>.jsonl, les captures dans /out.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import * as playwright from "playwright-core";

const PROFILE = process.env.PROFILE ?? "chromium";
const STAGES = new Set((process.env.STAGES ?? "all").split(","));
const want = (stage) => STAGES.has("all") || STAGES.has(stage);
const OUT = process.env.OUT ?? "/out";
const PORT = 8378;
const ORIGIN = `http://localhost:${PORT}`;

const server = spawn("node", ["test-page/serve.mjs"], { env: { ...process.env, PORT: String(PORT), MEDIA_ROOT: "/media" }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve) => server.stdout.once("data", resolve));
const browser = await playwright[PROFILE].launch({
  args: PROFILE === "chromium" ? ["--autoplay-policy=no-user-gesture-required", "--enable-precise-memory-info"] : [],
  firefoxUserPrefs: PROFILE === "firefox" ? { "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0 } : undefined,
});
const record = (row) => {
  const line = JSON.stringify({ profile: PROFILE, ...row });
  console.log(line);
  appendFileSync(`${OUT}/${PROFILE}.jsonl`, line + "\n");
};

/** Une page de l'exemple, ses requêtes comptées. */
async function page({ file, styled = true, scale = 1, ass = null, viewport = { width: 1400, height: 900 }, extra = {} }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: scale });
  const tab = await context.newPage();
  const requests = [];
  const errors = [];
  tab.on("request", (request) => requests.push(new URL(request.url()).pathname));
  tab.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
  const query = new URLSearchParams({ url: `/media/${file}`, styled: styled ? "1" : "0", controls: "0", ...(ass ? { ass, fonts: "/media/fonts/DejaVuSerif.ttf" } : {}), ...extra });
  await tab.goto(`${ORIGIN}/ass.html?${query}`);
  await tab.evaluate(() => window.assTest.open());
  return { context, tab, requests, errors };
}

/** Le numéro de la piste ASS de la lecture ouverte. */
const assTrack = (tab, codec = "S_TEXT/ASS") => tab.evaluate((codec) => window.assTest.playback.subtitleTracks.find((t) => t.codecId === codec)?.number ?? null, codec);

/**
 * Fige l'image à l'instant `fileSeconds` du fichier (l'élément est en avance du décalage de présentation) et attend que le
 * calque ait dessiné cet instant-là.
 */
async function showAt(tab, fileSeconds) {
  return tab.evaluate(async (fileSeconds) => {
    const { playback, video, renderer } = window.assTest;
    video.pause();
    const target = fileSeconds + playback.presentationDelay + 0.001;
    if (Math.abs(video.currentTime - target) > 0.002) {
      // Un saut sur place ne lève pas toujours `seeked` : attendu deux secondes au plus.
      const seeked = new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
      playback.seek(target);
      await Promise.race([seeked, new Promise((r) => setTimeout(r, 2000))]);
    }
    const until = performance.now() + 5000;
    const expected = video.currentTime - playback.presentationDelay;
    // Un rendu à l'instant voulu ne suffit pas : après un saut lointain, les blocs arrivent avec la lecture du fichier,
    // après le premier rendu (vide). Attendu aussi qu'une image soit dessinée, 3 s au plus (un instant sans sous-titre).
    const inkUntil = performance.now() + 3000;
    while (performance.now() < until) {
      const at = Number(renderer?.element.dataset.renderedAt);
      const drawn = Number(renderer?.element.dataset.images) > 0 || performance.now() > inkUntil;
      if (Math.abs(at - expected) < 0.002 && video.readyState >= 2 && drawn) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    // Le canevas du worker est composé aux images d'écran suivantes ; le tout premier, à une nouvelle taille, a été vu
    // arriver jusqu'à 300 ms après le rendu (Chromium, densité 2) : un film en pause attend 400 ms avant la capture.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 400));
    return { current: video.currentTime, delay: playback.presentationDelay, renderedAt: Number(renderer?.element.dataset.renderedAt), renderer: renderer?.element.dataset.renderer };
  }, fileSeconds);
}

const stageBox = (tab) => tab.evaluate(() => {
  const r = document.getElementById("stage").getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
});


/** Un onglet d'analyse : décode les captures (PNG) et les compare dans le navigateur lui-même, sans dépendance. */
const lab = await (await browser.newContext()).newPage();
await lab.goto(`${ORIGIN}/ass.html`);

/**
 * Capture contre référence ffmpeg : écart moyen par canal, part des pixels qui diffèrent de plus de 32 sur un canal, et
 * une image des écarts (×4) écrite à côté. Le fond est un gris uni : seule la couche des sous-titres peut différer.
 */
async function compare(shot, refPath, diffPath) {
  const result = await lab.evaluate(async ([shot, refPath]) => {
    const load = async (blob) => {
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      return canvas.getContext("2d").getImageData(0, 0, bitmap.width, bitmap.height);
    };
    const a = await load(await (await fetch(`data:image/png;base64,${shot}`)).blob());
    const b = await load(await (await fetch(refPath)).blob());
    if (a.width !== b.width || a.height !== b.height) return { error: `tailles ${a.width}×${a.height} et ${b.width}×${b.height}` };
    const out = new ImageData(a.width, a.height);
    let sum = 0;
    let off = 0;
    let ink = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      let worst = 0;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.data[i + c] - b.data[i + c]);
        sum += d;
        worst = Math.max(worst, d);
        out.data[i + c] = Math.min(255, d * 4);
      }
      out.data[i + 3] = 255;
      if (worst > 32) off++;
      // Les pixels où ffmpeg a dessiné quelque chose (loin du gris du fond) : la base de la part en écart.
      if (Math.abs(b.data[i] - 128) > 12 || Math.abs(b.data[i + 1] - 128) > 12 || Math.abs(b.data[i + 2] - 128) > 12) ink++;
    }
    const canvas = new OffscreenCanvas(a.width, a.height);
    canvas.getContext("2d").putImageData(out, 0, 0);
    const diff = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
    let binary = "";
    for (let i = 0; i < diff.length; i += 32768) binary += String.fromCharCode(...diff.subarray(i, i + 32768));
    const pixels = a.width * a.height;
    return { width: a.width, height: a.height, meanAbs: +(sum / pixels / 3).toFixed(3), offPct: +((100 * off) / pixels).toFixed(3), offOfInkPct: +((100 * off) / Math.max(1, ink)).toFixed(2), inkPct: +((100 * ink) / pixels).toFixed(2), diff: btoa(binary) };
  }, [shot.toString("base64"), refPath]);
  if (result.diff) writeFileSync(diffPath, Buffer.from(result.diff, "base64"));
  delete result.diff;
  return result;
}

/** Les deux codes-barres d'une capture (image du film en haut, sous-titre dessous) : 10 bits, blanc = 1, carrés de 40 px. */
async function barcodes(shot, scale = 1) {
  return lab.evaluate(async ([shot, scale]) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${shot}`)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const read = (y) => {
      let value = 0;
      for (let bit = 0; bit < 10; bit++) {
        const [r, g, b] = context.getImageData(Math.round((40 * bit + 20) * scale), Math.round(y * scale), 1, 1).data;
        if ((r + g + b) / 3 > 180) value |= 1 << bit;
      }
      return value;
    };
    return { video: read(20), subtitle: read(80) };
  }, [shot.toString("base64"), scale]);
}

const shotOf = async (tab) => tab.screenshot({ clip: await stageBox(tab) });

/** Le film joue ; `count` captures espacées : l'écart (images) entre le code du sous-titre et celui de l'image. */
async function syncSamples(tab, count, scale = 1) {
  const gaps = [];
  for (let i = 0; i < count; i++) {
    const codes = await barcodes(await shotOf(tab), scale);
    gaps.push(codes.subtitle - codes.video);
    await tab.waitForTimeout(90);
  }
  const histogram = {};
  for (const gap of gaps) histogram[gap] = (histogram[gap] ?? 0) + 1;
  return histogram;
}

/** Lecture jusqu'à ce que l'horloge ait avancé de `seconds`. */
const playFor = (tab, seconds) =>
  tab.evaluate(async (seconds) => {
    const { video } = window.assTest;
    await video.play();
    const from = video.currentTime;
    const until = performance.now() + seconds * 4000 + 5000;
    while (video.currentTime - from < seconds && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
    return video.currentTime - from;
  }, seconds);

/** La place du canevas, de la vidéo et de l'élément, en pixels CSS de la page. */
const geometry = (tab) =>
  tab.evaluate(() => {
    const { video, renderer } = window.assTest;
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    };
    const canvas = renderer.element.querySelector("canvas");
    return { video: rect(video), element: rect(renderer.element), canvas: rect(canvas), fit: getComputedStyle(video).objectFit };
  });

// Aucun instant sur une image clé (toutes les 2 s) : un saut y atterrit quelques images plus loin.
const T = [0.52, 1.2, 2.08, 2.8, 3.6, 5.4];

try {
  if (want("smoke")) {
    const { context, tab, errors, requests } = await page({ file: "styled.mkv" });
    const track = await assTrack(tab);
    await tab.evaluate((t) => window.assTest.choose(t), track);
    const shown = await showAt(tab, 2.8);
    await tab.screenshot({ path: `${OUT}/${PROFILE}-smoke.png`, clip: await stageBox(tab) });
    record({ stage: "smoke", track, shown, mode: await tab.evaluate(() => window.assTest.mode), refusal: await tab.evaluate(() => [window.assTest.refusal, window.assTest.refusalMessage]), errors, assRequests: requests.filter((p) => /ass|jassub/.test(p)) });
    await context.close();
  }

  if (want("first")) {
    // La première image d'un moteur tout neuf : un canevas transféré au worker ne la montrait pas dans WebKit avant le
    // dessin suivant (capture vide 2 s après le rendu). Une seule capture, sans rien d'autre pour réveiller l'affichage.
    const { context, tab, errors } = await page({ file: "sync.mkv" });
    // Un instant où le code du sous-titre n'est pas nul (nul = absent), avant de choisir la piste.
    await tab.evaluate(async () => {
      const { playback, video } = window.assTest;
      video.pause();
      const seeked = new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
      playback.seek(1.2 + playback.presentationDelay + 0.001);
      await Promise.race([seeked, new Promise((r) => setTimeout(r, 2000))]);
    });
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    await tab.evaluate(async () => {
      const until = performance.now() + 8000;
      while (!(Number(window.assTest.renderer.element.dataset.images) > 0) && performance.now() < until) await new Promise((r) => setTimeout(r, 5));
    });
    await tab.waitForTimeout(1000);
    const first = await barcodes(await shotOf(tab));
    const second = await barcodes(await shotOf(tab));
    record({ stage: "first", first, second, visible: first.subtitle === first.video && first.video !== 0, errors });
    await context.close();
  }

  if (want("seekline")) {
    // Une réplique longue commencée avant l'image clé où le saut reprend (long.mkv : réplique i de 10i − 1,3 s à
    // 10i + 4,7 s, images clés toutes les 2 s ; un saut à 10i + 1 s reprend à 10i). En texte simple (SubRip, `subtitleAt`)
    // et en style (ASS, une image dessinée ou non), saut chargé ou non, en avant et en arrière, et à l'ouverture.
    const file = process.env.LONG_FILE ?? "long.mkv";
    const { context, tab, errors } = await page({ file });
    const ass = await assTrack(tab);
    const srt = await assTrack(tab, "S_TEXT/UTF8");
    await tab.evaluate((t) => window.assTest.choose(t), ass);
    const rows = [];
    const look = async (label, at) => {
      const loaded = await tab.evaluate((at) => {
        const { video, playback } = window.assTest;
        const t = at + playback.presentationDelay;
        for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= t && t < video.buffered.end(i)) return true;
        return false;
      }, at);
      const from = await tab.evaluate(() => window.assTest.video.currentTime);
      await showAt(tab, at);
      await tab.waitForTimeout(800);
      const row = await tab.evaluate((srt) => {
        const { video, playback, renderer } = window.assTest;
        return { current: +video.currentTime.toFixed(2), plain: playback.subtitleAt(video.currentTime, srt), styledImages: Number(renderer.element.dataset.images) };
      }, srt);
      rows.push({ label, from: +from.toFixed(2), at, loaded, ...row, ok: row.plain !== null && row.styledImages > 0 });
    };
    await look("en avant, non chargé", 31);
    await tab.evaluate(() => window.assTest.video.play());
    await tab.waitForTimeout(4000);
    // Mis en pause un moment avant : dans WebKit, un saut demandé dans la foulée de `pause()` était ignoré et le film
    // continuait (le défaut que traite la branche saut-apres-pause), ce qui ne dit rien des sous-titres.
    await tab.evaluate(() => window.assTest.video.pause());
    await tab.waitForTimeout(500);
    await look("en avant, chargé", 41);
    await look("en arrière, chargé", 31);
    await look("en arrière, lu plus tôt", 11);
    await tab.evaluate(() => window.assTest.open({ startSeconds: 80 }));
    await look("ouverture à 80 s, puis saut à 81", 81);
    await look("en arrière, non chargé", 61);
    await tab.evaluate(() => window.assTest.open({ startSeconds: 51 }));
    await look("ouverture au milieu d'une réplique (51 s)", 51);
    record({ stage: "seekline", file, rows, errors });
    await context.close();
  }

  if (want("dpr-debug")) {
    const { context, tab } = await page({ file: "styled.mkv", scale: 2 });
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    const log = [];
    const shown = await showAt(tab, 1.2);
    for (const wait of [0, 300, 1000]) {
      await tab.waitForTimeout(wait);
      const g = await geometry(tab);
      const r = await compare(await shotOf(tab), "/media/ref/styled-2560-1.20.png", `${OUT}/dbg-${wait}.png`);
      log.push({ wait, shown, offOfInkPct: r.offOfInkPct, g, ds: await tab.evaluate(() => ({ ...window.assTest.renderer.element.dataset })) });
    }
    record({ stage: "dpr-debug", log });
    await context.close();
  }

  if (want("compare")) {
    // Le rendu contre ffmpeg/libass, aux mêmes instants du fichier : 1280×720 à densité 1, puis 640×360 et densité 2.
    for (const [label, stageWidth, scale, times] of [["1280", 1280, 1, T], ["640", 640, 1, [1.2, 2.8]], ["2560", 1280, 2, [1.2, 2.8]]]) {
      const { context, tab, errors } = await page({ file: "styled.mkv", scale });
      await tab.evaluate((w) => (document.getElementById("stage").style.width = `${w}px`), stageWidth);
      await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
      for (const t of times) {
        const shown = await showAt(tab, t);
        const shot = await shotOf(tab);
        const name = `${PROFILE}-styled-${label}-${t.toFixed(2)}`;
        writeFileSync(`${OUT}/${name}.png`, shot);
        record({ stage: "compare", size: label, t, shown, ...(await compare(shot, `/media/ref/styled-${label}-${t.toFixed(2)}.png`, `${OUT}/${name}-diff.png`)), errors });
      }
      await context.close();
    }
    // Le même rendu depuis un fichier .ass à part (horloge du fichier, décalage de présentation retiré de même).
    const { context, tab } = await page({ file: "styled.mkv", ass: "/media/external.ass" });
    await tab.evaluate(() => window.assTest.choose(-1));
    const shown = await showAt(tab, 2.8);
    const shot = await shotOf(tab);
    writeFileSync(`${OUT}/${PROFILE}-external-2.80.png`, shot);
    record({ stage: "compare-external", t: 2.8, shown, mode: await tab.evaluate(() => window.assTest.mode), ...(await compare(shot, "/media/ref/styled-1280-2.80.png", `${OUT}/${PROFILE}-external-2.80-diff.png`)) });
    await context.close();
  }

  if (want("sync")) {
    const file = process.env.SYNC_FILE ?? "sync.mkv";
    const { context, tab, errors } = await page({ file });
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    const delay = await tab.evaluate(() => window.assTest.playback.presentationDelay);
    // À l'arrêt, image par image : l'instant dessiné est celui de l'image.
    const paused = {};
    for (const t of [3.0, 3.04, 3.08, 17.2, 41.0, 88.0]) {
      await showAt(tab, t);
      const codes = await barcodes(await shotOf(tab));
      paused[t] = codes.subtitle - codes.video;
    }
    record({ stage: "sync-paused", file, delay, gaps: paused, errors });
    for (const [label, rate, from] of [["1x", 1, 10], ["2x", 2, 30], ["0.5x", 0.5, 60]]) {
      await showAt(tab, from);
      await tab.evaluate((rate) => (window.assTest.video.playbackRate = rate), rate);
      await playFor(tab, 0.5 * rate);
      record({ stage: "sync-playing", file, rate: label, delay, gaps: await syncSamples(tab, 30) });
      await tab.evaluate(() => window.assTest.video.pause());
    }
    // Un saut en pleine lecture, puis la lecture qui reprend : l'écart après le saut.
    await tab.evaluate(() => (window.assTest.video.playbackRate = 1));
    await playFor(tab, 0.3);
    await tab.evaluate(() => window.assTest.playback.seek(75 + window.assTest.playback.presentationDelay));
    await playFor(tab, 0.5);
    record({ stage: "sync-after-seek", file, delay, gaps: await syncSamples(tab, 20) });
    // Sans retirer le décalage de présentation (simulé par un décalage du spectateur de −delay) : la mesure doit le voir.
    await tab.evaluate(() => window.assTest.renderer.setOffset(-window.assTest.playback.presentationDelay));
    await playFor(tab, 0.3);
    record({ stage: "sync-uncompensated", file, delay, expectedGap: Math.round(delay * 25), gaps: await syncSamples(tab, 20) });
    await tab.evaluate(() => window.assTest.renderer.setOffset(0));
    await tab.evaluate(() => window.assTest.video.pause());
    await context.close();
  }

  if (want("layout")) {
    const { context, tab, errors } = await page({ file: "styled.mkv" });
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    await showAt(tab, 2.8);
    const rows = { initial: await geometry(tab) };
    // Plus petit, puis une boîte plus haute que l'image (bandes noires dessus et dessous).
    await tab.evaluate(() => (document.getElementById("stage").style.width = "900px"));
    await tab.waitForTimeout(300);
    rows.width900 = await geometry(tab);
    await tab.evaluate(() => Object.assign(document.getElementById("stage").style, { width: "1000px", aspectRatio: "1 / 1" }));
    await tab.waitForTimeout(300);
    rows.square = await geometry(tab);
    await tab.screenshot({ path: `${OUT}/${PROFILE}-layout-square.png`, clip: await stageBox(tab) });
    // Image recadrée (`object-fit: cover`) dans une boîte large : le canevas déborde, l'élément le coupe.
    await tab.evaluate(() => {
      Object.assign(document.getElementById("stage").style, { width: "1280px", aspectRatio: "32 / 10" });
      window.assTest.video.style.objectFit = "cover";
    });
    await tab.waitForTimeout(300);
    rows.cover = await geometry(tab);
    await tab.screenshot({ path: `${OUT}/${PROFILE}-layout-cover.png`, clip: await stageBox(tab) });
    await tab.evaluate(() => {
      Object.assign(document.getElementById("stage").style, { width: "1280px", aspectRatio: "16 / 9" });
      window.assTest.video.style.objectFit = "";
    });
    // Plein écran du parent (pas de la vidéo : un plein écran de la vidéo seule cache tout calque).
    const fullscreen = await tab.evaluate(async () => {
      try {
        await document.getElementById("stage").requestFullscreen();
        await new Promise((r) => setTimeout(r, 500));
        return { ok: true, size: [innerWidth, innerHeight] };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    });
    rows.fullscreen = { ...fullscreen, ...(fullscreen.ok ? await geometry(tab) : {}) };
    if (fullscreen.ok) {
      await tab.screenshot({ path: `${OUT}/${PROFILE}-layout-fullscreen.png` });
      await tab.evaluate(() => document.exitFullscreen());
    }
    const canvasPixels = await tab.evaluate(() => window.assTest.renderer.element.querySelector("canvas").getBoundingClientRect().width * devicePixelRatio);
    record({ stage: "layout", rows, canvasPixels, errors });
    await context.close();
  }

  if (want("rebuild")) {
    // Le changement de piste son reconstruit le lecteur : lecture et moteur de sous-titres détruits, puis recréés.
    const { context, tab, errors } = await page({ file: "sync.mkv" });
    const cdp = PROFILE === "chromium" ? await context.newCDPSession(tab) : null;
    const heap = async () => {
      if (!cdp) return null;
      await cdp.send("HeapProfiler.collectGarbage");
      return (await cdp.send("Runtime.getHeapUsage")).usedSize;
    };
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    await showAt(tab, 20);
    const before = await heap();
    const rounds = [];
    for (let i = 0; i < 10; i++) {
      const audio = i % 2 === 0 ? 3 : 2;
      const ms = await tab.evaluate(async (audio) => {
        const started = performance.now();
        const at = window.assTest.video.currentTime - window.assTest.playback.presentationDelay;
        await window.assTest.open({ startSeconds: at, audioTrackNumber: audio });
        // La première image dessinée par le nouveau moteur.
        const until = performance.now() + 8000;
        while (!window.assTest.renderer?.element.dataset.renderedAt && performance.now() < until) await new Promise((r) => setTimeout(r, 10));
        return Math.round(performance.now() - started);
      }, audio);
      await showAt(tab, 20 + i);
      const codes = await barcodes(await shotOf(tab));
      rounds.push({ audio, ms, gap: codes.subtitle - codes.video, workers: PROFILE === "chromium" ? tab.workers().length : null });
    }
    const after = await heap();
    await tab.evaluate(() => {
      window.assTest.renderer.destroy();
      window.assTest.playback.destroy();
    });
    await tab.waitForTimeout(500);
    record({ stage: "rebuild", rounds, heapBefore: before, heapAfter: after, workersAfterDestroy: PROFILE === "chromium" ? tab.workers().length : null, layersLeft: await tab.evaluate(() => document.querySelectorAll("[data-lumen-styled-subtitles]").length), errors });
    await context.close();
  }

  if (want("fallback")) {
    const rows = {};
    // Un en-tête abîmé : refus nommé, et le texte simple reste.
    let { context, tab } = await page({ file: "broken.mkv" });
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    await tab.evaluate(() => window.assTest.playback.seek(1.2));
    await tab.waitForTimeout(400);
    rows.broken = await tab.evaluate(() => ({ mode: window.assTest.mode, refusal: window.assTest.refusal, text: window.assTest.playback.subtitleAt(window.assTest.video.currentTime) }));
    await context.close();
    // Une piste SubRip : pas d'ASS, texte simple.
    ({ context, tab } = await page({ file: "styled.mkv" }));
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab, "S_TEXT/UTF8"));
    rows.subrip = await tab.evaluate(() => ({ mode: window.assTest.mode, refusal: window.assTest.refusal }));
    // Un fichier à part introuvable.
    await context.close();
    ({ context, tab } = await page({ file: "styled.mkv", ass: "/media/absent.ass" }));
    await tab.evaluate(() => window.assTest.choose(-1));
    rows.missingExternal = await tab.evaluate(() => ({ mode: window.assTest.mode, refusal: window.assTest.refusal }));
    await context.close();
    record({ stage: "fallback", rows });
  }

  if (want("off")) {
    // L'option éteinte : rien de l'entrée ASS n'est demandé, et le texte simple s'affiche.
    const { context, tab, requests, errors } = await page({ file: "styled.mkv", styled: false });
    await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
    await showAt(tab, 2.8);
    await playFor(tab, 1);
    const plain = await tab.evaluate(() => document.getElementById("plain").textContent);
    await tab.screenshot({ path: `${OUT}/${PROFILE}-off.png`, clip: await stageBox(tab) });
    record({ stage: "off", mode: await tab.evaluate(() => window.assTest.mode), plain, assRequests: requests.filter((p) => /lumen-ass|jassub|woff2|styledStore|attachedFonts/.test(p)), allDist: [...new Set(requests.filter((p) => p.startsWith("/dist/")))], errors });
    await context.close();
    // Allumée : ce qui est téléchargé, et seulement au choix d'une piste ASS.
    const on = await page({ file: "styled.mkv" });
    const beforeSelect = on.requests.filter((p) => /jassub|woff2|lumen-ass-worker/.test(p));
    await on.tab.evaluate((t) => window.assTest.choose(t), await assTrack(on.tab));
    record({ stage: "on", beforeSelect, afterSelect: [...new Set(on.requests.filter((p) => /lumen-ass|jassub|woff2|styledStore|attachedFonts/.test(p)))] });
    await on.context.close();
  }

  if (want("cost")) {
    // Le coût : temps de rendu (worker), images perdues avec et sans le style, mémoire du tas WebAssembly. Sans carte
    // graphique dans le conteneur, WebGL y est logiciel (SwiftShader) : le canevas 2D est mesuré à côté.
    const variants = [
      { file: "heavy.mkv", styled: false },
      { file: "heavy.mkv", styled: true, canvas2d: "0" },
      { file: "heavy.mkv", styled: true, canvas2d: "1" },
      { file: "sync.mkv", styled: false },
      { file: "sync.mkv", styled: true, canvas2d: "0" },
      { file: "sync.mkv", styled: true, canvas2d: "1" },
    ];
    for (const variant of variants) {
      const { context, tab, errors } = await page({ file: variant.file, styled: variant.styled, extra: variant.canvas2d ? { canvas2d: variant.canvas2d } : {} });
      await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
      await showAt(tab, 5);
      const result = await tab.evaluate(async () => {
        const { video, renderer } = window.assTest;
        const longTasks = [];
        let observer = null;
        try {
          observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries().map((e) => e.duration)));
          observer.observe({ entryTypes: ["longtask"] });
        } catch {}
        const data = () => ({ renders: Number(renderer?.element.dataset.renders ?? 0), ms: Number(renderer?.element.dataset.renderTotalMs ?? 0), libass: Number(renderer?.element.dataset.libassTotalMs ?? 0) });
        const quality0 = video.getVideoPlaybackQuality?.();
        const start = data();
        const clock0 = video.currentTime;
        await video.play();
        const started = performance.now();
        while (performance.now() - started < 20000) await new Promise((r) => setTimeout(r, 200));
        video.pause();
        observer?.disconnect();
        const wall = (performance.now() - started) / 1000;
        const end = data();
        const quality = video.getVideoPlaybackQuality?.();
        return {
          renderer: renderer?.element.dataset.renderer ?? null,
          playedSeconds: +(video.currentTime - clock0).toFixed(2),
          wallSeconds: +wall.toFixed(2),
          renders: end.renders - start.renders,
          meanRenderMs: end.renders > start.renders ? +((end.ms - start.ms) / (end.renders - start.renders)).toFixed(2) : null,
          workerBusyPct: +((100 * (end.ms - start.ms)) / (wall * 1000)).toFixed(1),
          libassSharePct: end.ms > start.ms ? +((100 * (end.libass - start.libass)) / (end.ms - start.ms)).toFixed(0) : null,
          frames: quality && quality0 ? { total: quality.totalVideoFrames - quality0.totalVideoFrames, dropped: quality.droppedVideoFrames - quality0.droppedVideoFrames } : null,
          longTasks: longTasks.length,
          heapMiB: renderer ? +(Number(renderer.element.dataset.heapBytes) / 1048576).toFixed(1) : null,
          events: renderer ? Number(renderer.element.dataset.events) : null,
          mainHeapMiB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
        };
      });
      record({ stage: "cost", ...variant, ...result, errors });
      await context.close();
    }
  }

  if (want("leak")) {
    // Vingt reconstructions, avec puis sans le style : ce que le tas du fil principal garde (Chromium, après ramassage).
    for (const styled of [false, true]) {
      const { context, tab } = await page({ file: "sync.mkv", styled });
      const cdp = PROFILE === "chromium" ? await context.newCDPSession(tab) : null;
      const heap = async () => {
        if (!cdp) return null;
        await cdp.send("HeapProfiler.collectGarbage");
        await cdp.send("HeapProfiler.collectGarbage");
        return +((await cdp.send("Runtime.getHeapUsage")).usedSize / 1048576).toFixed(2);
      };
      await tab.evaluate((t) => window.assTest.choose(t), await assTrack(tab));
      await showAt(tab, 20);
      const heaps = [await heap()];
      for (let i = 0; i < 20; i++) {
        await tab.evaluate(async (audio) => {
          await window.assTest.open({ startSeconds: 20, audioTrackNumber: audio });
          await new Promise((r) => setTimeout(r, 150));
        }, i % 2 === 0 ? 3 : 2);
        if (i % 5 === 4) heaps.push(await heap());
      }
      record({ stage: "leak", styled, heapsMiB: heaps, workers: PROFILE === "chromium" ? tab.workers().length : null });
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.kill();
}
