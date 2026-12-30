// `<lumen-player>` et l'entrée `@lk59/lumen-core/ass` ensemble, dans de vrais navigateurs et à la souris (Playwright) :
// choix d'une piste ASS dans le menu, retour au SubRip puis à « Aucun », changement de piste son (lecteur reconstruit),
// sauts par la barre, pause, plein écran, pleine fenêtre, redimensionnement, commandes montrées ou cachées (les clics et
// les menus passent au-dessus du calque), deux lecteurs dans une page, destruction ; et sans la prise, rien de l'entrée
// téléchargé et la piste ASS en texte simple. Voir benches/ass/README.md.
//
//   docker run --rm --name lumen-ass-bench --cpus 4 --shm-size 1g --user "$(id -u):$(id -g)" -e HOME=/tmp \
//     -v "$PWD":/app:ro -v <médias>:/media:ro -v <sorties>:/out -w /app -e PROFILE=chromium \
//     mcr.microsoft.com/playwright:v1.66.1-noble node benches/ass/player.mjs
//
// Médias de make-media.sh : player.mkv (code-barres image par image, deux pistes son, ASS qui dessine le même code,
// SubRip « TEXTE SIMPLE ») et styled.mkv (ASS avec du texte).
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import * as playwright from "playwright-core";

const PROFILE = process.env.PROFILE ?? "chromium";
const OUT = process.env.OUT ?? "/out";
const PORT = 8379;
const ORIGIN = `http://localhost:${PORT}`;
const server = spawn("node", ["test-page/serve.mjs"], { env: { ...process.env, PORT: String(PORT), MEDIA_ROOT: "/media" }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve) => server.stdout.once("data", resolve));
const browser = await playwright[PROFILE].launch({
  args: PROFILE === "chromium" ? ["--autoplay-policy=no-user-gesture-required"] : [],
  // `PIP_TOGGLE=1` garde la bascule d'image dans l'image de Firefox : elle prend l'appui d'un clic sur la vidéo à sa place,
  // même sous les commandes et les menus du lecteur (clics perdus, vidéo partie en image dans l'image). Retirée par défaut.
  firefoxUserPrefs: PROFILE === "firefox" ? { "media.autoplay.default": 0, "media.autoplay.blocking_policy": 0, ...(process.env.PIP_TOGGLE === "1" ? {} : { "media.videocontrols.picture-in-picture.video-toggle.enabled": false }) } : undefined,
});
const results = [];
const check = (name, ok, detail = {}) => {
  const row = { profile: PROFILE, check: name, ok: !!ok, ...detail };
  results.push(row);
  console.log(JSON.stringify(row));
  appendFileSync(`${OUT}/player-${PROFILE}.jsonl`, JSON.stringify(row) + "\n");
};

async function open(query) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const tab = await context.newPage();
  const requests = [];
  const errors = [];
  tab.on("request", (request) => requests.push(new URL(request.url()).pathname));
  tab.on("pageerror", (error) => errors.push(String(error)));
  await tab.goto(`${ORIGIN}/player-ass.html?${query}`);
  // Le dernier lecteur ouvert : un seul joue par page (ENGINE.md, « One player per page »), le précédent est préempté.
  await tab.waitForFunction(() => window.players?.at(-1)?.player?.subtitleTracks.length > 0 && window.players.at(-1).player.state !== "loading", null, { timeout: 30000 })
    .catch(async (error) => { console.log(JSON.stringify({ query, waiting: await tab.evaluate(() => window.players?.map((p) => [p.player?.state, p.player?.subtitleTracks.length])), errors })); throw error; });
  return { context, tab, requests, errors };
}

/** Dans le shadow DOM du lecteur `i`. */
const inPlayer = (tab, i, fn, arg) => tab.evaluate(([i, source, arg]) => {
  const host = window.players[i];
  return new Function("host", "root", "player", "arg", `return (${source})(host, root, player, arg)`)(host, host.shadowRoot, host.player, arg);
}, [i, fn.toString(), arg]);

/**
 * Montre les commandes (la souris bouge sur l'image), puis clique au centre d'un bouton ou d'une ligne de menu, à la souris
 * et aux coordonnées : `locator.click()` de Playwright n'envoyait parfois aucun événement à une ligne de menu sous Firefox.
 */
async function press(tab, i, selector) {
  const at = await reveal(tab, i, selector);
  await click(tab, at[0], at[1]);
}

/**
 * Un clic de souris dont l'appui est vérifié arrivé à la page. Sous Firefox, Playwright en perdait parfois un : le mouvement
 * arrivait sur la ligne de menu, ni `pointerdown` ni `click` ensuite (rien dans un écouteur de la fenêtre en capture), et le
 * même clic refait passait. Refait une fois dans ce cas seulement, compté dans `lostClicks` : un appui reçu sans effet reste
 * un échec du lecteur.
 */
let lostClicks = 0;
async function click(tab, x, y) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await tab.evaluate(() => {
      window.__down = false;
      window.addEventListener("pointerdown", () => (window.__down = true), { capture: true, once: true });
    });
    await tab.mouse.click(x, y);
    if (await tab.waitForFunction(() => window.__down, null, { timeout: 1000 }).then(() => true, () => false)) return;
    lostClicks++;
  }
  throw new Error(`clic en ${Math.round(x)},${Math.round(y)} : aucun appui reçu, deux fois`);
}

/** La souris bouge sur l'image jusqu'à ce que `selector` soit affiché ; rend son centre. */
async function reveal(tab, i, selector) {
  const box = await inPlayer(tab, i, (host) => { host.scrollIntoView({ block: "nearest" }); const r = host.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
  await tab.mouse.move(box[0] + box[2] / 2, box[1] + box[3] / 2);
  await tab.mouse.move(box[0] + box[2] / 2 + 5, box[1] + box[3] / 2 + 5);
  const ok = await waitFor(tab, i, (_h, root, _p, selector) => { const e = root.querySelector(selector); const r = e?.getBoundingClientRect(); return !!r && r.width > 0 && getComputedStyle(e).visibility !== "hidden" && Number(getComputedStyle(e.closest(".fade") ?? e).opacity) > 0.9; }, selector, 10000);
  if (!ok) throw new Error(`${selector} : absent ou caché`);
  return inPlayer(tab, i, (_h, root, _p, selector) => { const r = root.querySelector(selector).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }, selector);
}

/** Ouvre un menu et attend la fin de son ressort (échelle et découpe) : cliqué pendant, le point visé bouge encore. */
async function openMenu(tab, i, name) {
  await press(tab, i, `[data-k="${name}"]`);
  await waitFor(tab, i, (_h, root) => !root.querySelector(".menu").hidden && root.querySelector(".menu").getAnimations().every((a) => a.playState !== "running"));
}

async function chooseSubtitle(tab, i, key) {
  await openMenu(tab, i, "subtitles");
  await press(tab, i, `.menu [data-key="${key}"]`);
}

const tracks = (tab, i) => inPlayer(tab, i, (_h, _r, player) => ({
  ass: player.subtitleTracks.find((t) => t.styled)?.id ?? null,
  srt: player.subtitleTracks.find((t) => !t.styled && t.kind === "text")?.id ?? null,
  audio: player.audioTracks.map((t) => t.number),
  current: player.currentAudioTrack,
}));

/** Le calque stylé : combien, visible ou non, ce qu'il a dessiné, et où il est par rapport à l'image. */
const layer = (tab, i) => inPlayer(tab, i, (host, root) => {
  const layers = root.querySelectorAll("[data-lumen-styled-subtitles]");
  const strays = host.querySelectorAll("[data-lumen-styled-subtitles]").length + document.querySelectorAll("[data-lumen-styled-subtitles]").length;
  const element = layers[0];
  const video = root.querySelector("video");
  const rect = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
  const line = root.querySelector(".subs .line");
  return {
    count: layers.length,
    strays,
    inStage: element ? element.parentElement === video.parentElement : null,
    shown: element ? getComputedStyle(element).display !== "none" : false,
    images: element ? Number(element.dataset.images) : null,
    renderer: element?.dataset.renderer ?? null,
    video: rect(video),
    element: element ? rect(element) : null,
    canvas: element?.querySelector("canvas") ? rect(element.querySelector("canvas")) : null,
    plain: line && !line.hidden ? line.textContent : null,
  };
});

/** En pause, l'image et le sous-titre affichés : leurs deux codes-barres (le sous-titre les dessine juste dessous). */
let shots = 0;
async function codes(tab, i) {
  // Dans le cadre de la fenêtre : `clip` prend des coordonnées de page, la boîte mesurée en a de fenêtre.
  await inPlayer(tab, i, (host) => host.scrollIntoView({ block: "nearest" }));
  const v = (await layer(tab, i)).video;
  // Les pastilles du haut couvrent les codes : les commandes sont masquées le temps de la capture, pas le calque.
  await inPlayer(tab, i, (_h, root) => root.querySelector(".controls").style.setProperty("visibility", "hidden"));
  await tab.waitForTimeout(500);
  const shot = await tab.screenshot({ clip: { x: v[0], y: v[1], width: v[2], height: v[3] } });
  await inPlayer(tab, i, (_h, root) => root.querySelector(".controls").style.removeProperty("visibility"));
  shots += 1;
  writeFileSync(`${OUT}/player-${PROFILE}-${shots}.png`, shot);
  return tab.evaluate(async ([png, scale]) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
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
  }, [shot.toString("base64"), v[2] / 1280]);
}

const waitFor = (tab, i, fn, arg, timeout = 8000) => tab.waitForFunction(([i, source, arg]) => {
  const host = window.players[i];
  return new Function("host", "root", "player", "arg", `return (${source})(host, root, player, arg)`)(host, host.shadowRoot, host.player, arg);
}, [i, fn.toString(), arg], { timeout }).then(() => true, () => false);

const drawn = (tab, i) => waitFor(tab, i, (_h, root) => { const e = root.querySelector("[data-lumen-styled-subtitles]"); return e && getComputedStyle(e).display !== "none" && Number(e.dataset.images) > 0; });

/** La boîte du canevas suit l'image (object-fit: contain) : à un pixel près. */
function fits(l) {
  if (!l.element || !l.canvas) return false;
  const [x, y, w, h] = l.video;
  const scale = Math.min(w / 1280, h / 720);
  const pw = 1280 * scale;
  const ph = 720 * scale;
  const expect = [x + (w - pw) / 2, y + (h - ph) / 2, pw, ph];
  return l.element.every((v, k) => Math.abs(v - l.video[k]) <= 1) && l.canvas.every((v, k) => Math.abs(v - expect[k]) <= 1.5);
}

const workers = (tab) => (PROFILE === "chromium" ? tab.workers().length : null);
const pauseAt = async (tab, i) => {
  await inPlayer(tab, i, (_h, _r, player) => player.pause());
  await tab.waitForTimeout(300);
};

try {
  // --- un lecteur, la prise branchée ------------------------------------------------------------
  {
    const { context, tab, requests, errors } = await open("url=/media/player.mkv");
    const t = await tracks(tab, 0);
    check("pistes annoncées", t.ass !== null && t.srt !== null && t.audio.length === 2, t);
    check("rien de l'entrée avant le choix", !requests.some((p) => /jassub|lumen-ass-worker|lumen-ass-font/.test(p)), { requests: requests.filter((p) => /ass|jassub/.test(p)) });
    const baseWorkers = workers(tab);

    // Pause à la souris (le bouton central), puis la piste ASS par le menu.
    await press(tab, 0, '[data-k="play"]');
    await tab.waitForTimeout(400);
    await chooseSubtitle(tab, 0, `s${t.ass}`);
    check("ASS choisie au menu : dessinée", await drawn(tab, 0), await layer(tab, 0));
    let l = await layer(tab, 0);
    check("calque à côté de la vidéo, un seul, rien hors du shadow DOM", l.count === 1 && l.inStage && l.strays === 0, l);
    check("calque sur l'image", fits(l), l);
    check("pas de texte simple par-dessus", l.plain === null, { plain: l.plain });
    let c = await codes(tab, 0);
    check("en pause : sous-titre = image", c.video !== 0 && Math.abs(c.subtitle - c.video) <= 1, c);
    check("un worker de plus", PROFILE !== "chromium" || workers(tab) === baseWorkers + 1, { before: baseWorkers, after: workers(tab) });

    // Les clics passent au travers : sur une barre blanche du code dessiné par le sous-titre, hors des pastilles, c'est le
    // fond des commandes qui répond (un clic y met en lecture).
    const point = await inPlayer(tab, 0, (_h, root) => {
      const r = root.querySelector("video").getBoundingClientRect();
      const y = r.y + (80 * r.height) / 720;
      let best = null;
      for (let bit = 9; bit >= 0; bit--) {
        const x = r.x + ((40 * bit + 20) * r.width) / 1280;
        const hit = root.elementFromPoint(x, y);
        best = { x, y, hit: hit?.className ?? hit?.tagName, onLayer: !!hit?.closest("[data-lumen-styled-subtitles]") };
        if (hit?.classList.contains("controls")) break;
      }
      return best;
    });
    check("le calque ne prend pas le point", !point.onLayer, point);
    const before = await inPlayer(tab, 0, (_h, _r, player) => player.state);
    await click(tab, point.x, point.y);
    await tab.waitForTimeout(600);
    const after = await inPlayer(tab, 0, (_h, _r, player) => player.state);
    check("un clic sur le sous-titre dessiné met en lecture", before === "paused" && after !== "paused", { before, after });
    await pauseAt(tab, 0);

    // Le menu ouvert passe au-dessus du calque : entier dans le cadre, et un clic de souris à ses coordonnées (pas sur
    // l'élément) choisit le SubRip. `elementFromPoint` ne suffit pas : WebKit y répond `.controls` sous un menu visible.
    await openMenu(tab, 0, "subtitles");
    const menu = await inPlayer(tab, 0, (host, root, _p, key) => {
      const frame = host.getBoundingClientRect();
      const m = root.querySelector(".menu").getBoundingClientRect();
      const r = root.querySelector(`.menu [data-key="${key}"]`).getBoundingClientRect();
      return { inside: m.left >= frame.left && m.right <= frame.right && m.top >= frame.top, x: r.x + r.width / 2, y: r.y + r.height / 2, menu: [m.x, m.y, m.width, m.height].map(Math.round) };
    }, `s${t.srt}`);
    check("menu entier dans le cadre", menu.inside, menu);
    await click(tab, menu.x, menu.y);
    await tab.waitForTimeout(600);
    l = await layer(tab, 0);
    check("SubRip : calque caché, texte simple", !l.shown && l.plain?.includes("TEXTE SIMPLE"), l);
    await chooseSubtitle(tab, 0, "snone");
    await tab.waitForTimeout(600);
    l = await layer(tab, 0);
    check("Aucun : ni calque ni texte", !l.shown && l.plain === null, l);
    await chooseSubtitle(tab, 0, `s${t.ass}`);
    check("ASS de nouveau", await drawn(tab, 0));

    // Sauts à la souris sur la barre, en avant puis en arrière, film en pause.
    for (const [name, fraction] of [["saut avant", 0.7], ["saut arrière", 0.2]]) {
      const bar = await inPlayer(tab, 0, (_h, root) => { const r = root.querySelector(".seek").getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; });
      await reveal(tab, 0, ".seek");
      await click(tab, bar[0] + bar[2] * fraction, bar[1] + bar[3] / 2);
      await tab.waitForTimeout(2500);
      await pauseAt(tab, 0);
      await drawn(tab, 0);
      c = await codes(tab, 0);
      const at = await inPlayer(tab, 0, (_h, _r, player) => player.position);
      check(`${name} : sous-titre = image`, c.video !== 0 && Math.abs(c.subtitle - c.video) <= 1, { ...c, at });
    }

    // Changement de piste son : le lecteur est reconstruit, le moteur de sous-titres aussi.
    const other = t.audio.find((n) => n !== t.current);
    await openMenu(tab, 0, "audio");
    await press(tab, 0, `.menu [data-key="a${other}"]`);
    const rebuilt = await waitFor(tab, 0, (_h, _r, player, other) => player.currentAudioTrack === other && player.state !== "switching", other, 15000);
    await pauseAt(tab, 0);
    check("piste son changée", rebuilt, await tracks(tab, 0));
    check("reconstruit : ASS dessinée", await drawn(tab, 0, 10000), await layer(tab, 0));
    l = await layer(tab, 0);
    check("reconstruit : un seul calque", l.count === 1 && l.strays === 0, l);
    check("reconstruit : un seul worker de rendu", PROFILE !== "chromium" || workers(tab) === baseWorkers + 1, { before: baseWorkers, after: workers(tab) });
    c = await codes(tab, 0);
    check("reconstruit : sous-titre = image", c.video !== 0 && Math.abs(c.subtitle - c.video) <= 1, c);

    // Redimensionnement.
    await tab.evaluate(() => Object.assign(window.players[0].style, { width: "640px", height: "480px" }));
    await tab.waitForTimeout(800);
    l = await layer(tab, 0);
    check("redimensionné 640×480 : calque sur l'image", fits(l), l);
    await tab.evaluate(() => Object.assign(window.players[0].style, { width: "960px", height: "540px" }));
    await tab.waitForTimeout(800);

    // Plein écran par le bouton.
    await press(tab, 0, '[data-k="fullscreen"]');
    await tab.waitForTimeout(1200);
    l = await layer(tab, 0);
    const full = await inPlayer(tab, 0, (_h, _r, player) => ({ fullscreen: player.fullscreen, mode: player.fullscreenMode, element: document.fullscreenElement?.id ?? null }));
    check("plein écran : calque sur l'image", full.fullscreen && fits(l) && l.video[2] >= 1100, { ...full, ...l });
    await press(tab, 0, '[data-k="fullscreen"]');
    await tab.waitForTimeout(800);

    // Commandes cachées : en lecture, après le délai ; le calque ne passe toujours pas devant.
    await inPlayer(tab, 0, (_h, _r, player) => player.play());
    await tab.mouse.move(5, 5);
    const hidden = await waitFor(tab, 0, (host) => host.shadowRoot.querySelector(".controls").matches(".hidden, [data-hidden]") || getComputedStyle(host.shadowRoot.querySelector(".chrome")).opacity === "0", null, 8000);
    const hit = await inPlayer(tab, 0, (_h, root) => {
      const r = root.querySelector("video").getBoundingClientRect();
      const element = root.elementFromPoint(r.x + (60 * r.width) / 1280, r.y + (80 * r.height) / 720);
      return { onLayer: !!element?.closest("[data-lumen-styled-subtitles]"), hit: element?.className };
    });
    l = await layer(tab, 0);
    check("commandes cachées : calque dessiné, clics au lecteur", l.shown && !hit.onLayer, { hidden, ...hit });

    // Destruction.
    await tab.evaluate(() => window.players[0].remove());
    await tab.waitForTimeout(800);
    const left = await tab.evaluate(() => ({ layers: window.players[0].shadowRoot.querySelectorAll("[data-lumen-styled-subtitles], canvas").length, document: document.querySelectorAll("canvas, [data-lumen-styled-subtitles]").length }));
    check("détruit : ni calque ni canevas", left.layers === 0 && left.document === 0, left);
    check("détruit : plus de worker de rendu", PROFILE !== "chromium" || workers(tab) <= baseWorkers, { before: baseWorkers, after: workers(tab) });
    check("aucune erreur de page", errors.length === 0, { errors });
    await context.close();
  }

  // --- pleine fenêtre (pas de plein écran d'élément) ---------------------------------------------
  {
    const { context, tab } = await open("url=/media/player.mkv&window=1");
    const t = await tracks(tab, 0);
    await press(tab, 0, '[data-k="play"]');
    await chooseSubtitle(tab, 0, `s${t.ass}`);
    await drawn(tab, 0);
    await press(tab, 0, '[data-k="fullscreen"]');
    await tab.waitForTimeout(1000);
    const l = await layer(tab, 0);
    const mode = await inPlayer(tab, 0, (_h, _r, player) => ({ mode: player.fullscreenMode, fullscreen: player.fullscreen }));
    check("pleine fenêtre : calque sur l'image", mode.mode === "window" && mode.fullscreen && fits(l) && l.video[2] >= 1150, { ...mode, ...l });
    await context.close();
  }

  // --- deux lecteurs dans une page ---------------------------------------------------------------
  // Un seul joue à la fois (ENGINE.md, « One player per page ») : ouvrir l'un préempte l'autre, qui doit rendre son calque
  // et son worker ; rouvert, le premier redessine, à son instant, et le second ne garde rien.
  {
    const { context, tab, errors } = await open("url=/media/player.mkv&two=1");
    const t = await tracks(tab, 1);
    await press(tab, 1, '[data-k="play"]');
    await chooseSubtitle(tab, 1, `s${t.ass}`);
    check("deux lecteurs : le second dessine", await drawn(tab, 1), await layer(tab, 1));
    const base = PROFILE === "chromium" ? workers(tab) - 1 : null;
    await inPlayer(tab, 0, (host, _r, player) => player.load({ src: host.src }));
    await waitFor(tab, 0, (_h, _r, player) => player.subtitleTracks.length > 0 && player.state !== "loading", null, 30000);
    await press(tab, 0, '[data-k="play"]');
    await chooseSubtitle(tab, 0, `s${t.ass}`);
    const a = await drawn(tab, 0);
    const b = await layer(tab, 1);
    check("deux lecteurs : le premier rouvert dessine, le second préempté n'a plus de calque", a && b.count === 0, { a: await layer(tab, 0), b, state: await inPlayer(tab, 1, (_h, _r, player) => player.state) });
    const c = await codes(tab, 0);
    check("deux lecteurs : le premier à son instant", c.video !== 0 && Math.abs(c.subtitle - c.video) <= 1, c);
    check("deux lecteurs : un seul worker de rendu", PROFILE !== "chromium" || workers(tab) === base + 1, { base, after: workers(tab) });
    await tab.evaluate(() => window.players.forEach((p) => p.remove()));
    await tab.waitForTimeout(800);
    const canvases = await tab.evaluate(() => window.players.reduce((n, p) => n + p.shadowRoot.querySelectorAll("canvas, [data-lumen-styled-subtitles]").length, 0));
    check("deux lecteurs détruits : plus rien", canvases === 0 && (PROFILE !== "chromium" || workers(tab) <= base), { canvases, after: workers(tab) });
    check("deux lecteurs : aucune erreur", errors.length === 0, { errors });
    await context.close();
  }

  // --- sans la prise ------------------------------------------------------------------------------
  {
    const { context, tab, requests } = await open("url=/media/styled.mkv&styled=0");
    const t = await inPlayer(tab, 0, (_h, _r, player) => player.subtitleTracks.map((x) => [x.id, x.label, x.styled]));
    const assId = await tab.evaluate(() => window.players[0].player.subtitleTracks[0].id);
    await press(tab, 0, '[data-k="play"]');
    await inPlayer(tab, 0, (_h, _r, player) => player.seek(2.8));
    await tab.waitForTimeout(1500);
    await chooseSubtitle(tab, 0, `s${assId}`);
    await tab.waitForTimeout(800);
    const l = await layer(tab, 0);
    check("sans prise : piste ASS en texte simple", l.count === 0 && /Deux styles/.test(l.plain ?? ""), { tracks: t, plain: l.plain });
    check("sans prise : rien de l'entrée ASS téléchargé", !requests.some((p) => /lumen-ass|jassub|styledStore|attachedFonts/.test(p)), { requests: requests.filter((p) => p.startsWith("/dist/")) });
    await context.close();
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ profile: PROFILE, total: results.length, failed: failed.map((r) => r.check), lostClicks }));
  process.exitCode = failed.length ? 1 : 0;
  await browser.close();
  server.kill();
}
