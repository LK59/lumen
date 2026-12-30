// `<lumen-player>` : le lecteur complet en une balise, Web Component standard, sans dépendance (30/12/2026).
//
// Une interface posée sur `LumenPlayer` (le contrôleur) et rien d'autre : tout ce que fait un bouton passe par son API publique, si bien
// qu'un hôte qui dessine son propre lecteur a exactement les mêmes moyens. Le dessin et les gestes sont ceux du lecteur de Laterna,
// relevés et réécrits (voir `styles.ts` et `liquid.ts`) ; trois écarts voulus, parce que l'élément vit dans la page d'un autre :
// - le clavier n'écoute que lorsque le focus est dans l'élément, pas la fenêtre entière ;
// - Échap ferme un menu, M coupe le son, F met en plein écran (Laterna les avait retirés pour son application) ;
// - les menus sont des `role="menu"` aux lignes `menuitemradio` cochées, et une région `aria-live` dit ce qui change.
import type { DialogueMode, PlaybackRelay, RelayedOptions } from "../index";
import { LumenPlayer, PLAYBACK_RATES, type ExternalSubtitle, type OnScreenPerson, type OnScreenSource, type PlayerState, type StyledSubtitleFactory } from "./controller";
import { ICONS, skipIcon } from "./icons";
import { MENU_SPRING, attachLiquid, reducedMotion, springFrames } from "./liquid";
import { STYLES } from "./styles";
import { stringsFor, type PlayerStrings } from "./strings";

const HIDEABLE = ["seek-buttons", "volume", "audio", "subtitles", "settings", "speed", "dialogue", "pip", "fullscreen", "title", "time", "remaining", "ends-at", "onscreen"] as const;
export type HideableControl = (typeof HIDEABLE)[number];

/** Les délais du masquage, ceux de Laterna : 3 s après l'image, 10 s après une commande, 5 s après la barre. */
const HIDE_AFTER_PICTURE_MS = 3_000;
const HIDE_AFTER_CONTROL_MS = 10_000;
const HIDE_AFTER_SEEKBAR_MS = 5_000;
/** Une rafale de sauts : des appuis à moins de 500 ms ; une cible hors tampon attend 250 ms de calme avant de partir. */
const BURST_MS = 500;
const BURST_SETTLE_MS = 250;
const TOUCH_SLOP_PX = 6;
const SUBTITLE_SIZES = [0.75, 0.875, 1, 1.2, 1.45] as const;
const MENU_RADIUS = 22;
const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";

type MenuName = "audio" | "subtitles" | "settings";
type ViewName = MenuName | "dialogue" | "appearance" | "speed";

/** Créé au premier élément, pas à l'import : un import côté serveur (rendu, tests) n'a pas de `document`. */
let template: HTMLTemplateElement | null = null;

function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, html = ""): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (html) node.innerHTML = html;
  return node;
};

/** La plus petite taille où une réplique s'écrit, réduction comprise (px CSS). */
const MIN_LINE_PX = 12;

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export class LumenPlayerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ["src", "title", "poster", "lang", "hide", "start", "muted", "seek-step", "closable", "dialogue"];
  }

  private readonly root: ShadowRoot;
  private controller: LumenPlayer | null = null;
  private life = new AbortController();
  private texts: PlayerStrings = stringsFor("en");
  private overrides: Partial<PlayerStrings> | undefined;
  private hostRelay: PlaybackRelay | undefined;
  private hostEngine: Partial<RelayedOptions> | undefined;
  private hostOnScreen: OnScreenSource | null = null;
  private hostStyled: StyledSubtitleFactory | null = null;
  private hostSubtitles: ExternalSubtitle[] = [];
  private loadQueued = false;

  // Les nœuds, posés une fois.
  private readonly $: Record<string, HTMLElement> = {};
  private video!: HTMLVideoElement;

  // L'état de l'interface.
  private chromeHidden = false;
  private hideTimer = 0;
  private menu: { name: MenuName; view: ViewName; opener: HTMLElement; node: HTMLElement } | null = null;
  private dragging: { pointer: string; startX: number; startValue: number; moved: boolean; value: number } | null = null;
  private seekTarget: number | null = null;
  private burst = { total: 0, last: 0, timer: 0, hideTimer: 0 };
  private onScreenOpen = false;
  private lastPeople: OnScreenPerson[] = [];
  private noticeTimer = 0;
  private downType = "mouse";
  private downOnBackground = false;
  private swipe: { x: number; y: number; t: number } | null = null;
  private volumeFixed = false;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open", delegatesFocus: false });
  }

  // --- ce que l'hôte règle ----------------------------------------------------------------------

  /** Le contrôleur, pour tout ce que les attributs ne disent pas. */
  get player(): LumenPlayer | null {
    return this.controller;
  }

  get strings(): PlayerStrings {
    return this.texts;
  }
  set strings(value: Partial<PlayerStrings>) {
    this.overrides = value;
    this.applyLanguage();
  }

  set relay(value: PlaybackRelay | undefined) {
    this.hostRelay = value;
    this.controller?.configure({ relay: value });
  }
  set engineOptions(value: Partial<RelayedOptions> | undefined) {
    this.hostEngine = value;
    this.controller?.configure({ engine: value });
  }
  set onScreen(value: OnScreenSource | null) {
    this.hostOnScreen = value;
    this.controller?.configure({ onScreen: value });
  }
  set styledSubtitles(value: StyledSubtitleFactory | null) {
    this.hostStyled = value;
    this.controller?.configure({ styledSubtitles: value });
  }
  /** Des fichiers SRT ou WebVTT à côté du film ; donnés après l'ouverture, ils s'ajoutent à la liste. */
  set subtitles(value: ExternalSubtitle[]) {
    this.hostSubtitles = value ?? [];
    if (this.controller && this.controller.state !== "idle") for (const external of this.hostSubtitles) void this.controller.addSubtitles(external);
  }

  get src(): string {
    return this.getAttribute("src") ?? "";
  }
  set src(value: string) {
    this.setAttribute("src", value);
  }

  private hides(control: HideableControl): boolean {
    return (this.getAttribute("hide") ?? "").split(/[\s,]+/).includes(control);
  }

  private get step(): number {
    const n = Number(this.getAttribute("seek-step"));
    return Number.isFinite(n) && n > 0 ? n : 10;
  }

  // --- cycle de vie -----------------------------------------------------------------------------

  connectedCallback(): void {
    if (!this.$.controls) this.build();
    this.life = new AbortController();
    if (!this.hasAttribute("tabindex")) this.tabIndex = 0;
    this.setAttribute("role", "region");
    this.applyLanguage();
    // Créé à la connexion, pas au constructeur : les propriétés (`relay`, `onScreen`…) posées juste après `createElement` sont lues.
    queueMicrotask(() => {
      if (!this.isConnected) return;
      this.createController();
      if (this.src) this.queueLoad();
    });
    this.listen();
    attachLiquid(this.root, this.life.signal);
    const resize = new ResizeObserver(() => this.layout());
    resize.observe(this);
    this.life.signal.addEventListener("abort", () => resize.disconnect());
  }

  disconnectedCallback(): void {
    this.life.abort();
    clearTimeout(this.hideTimer);
    this.controller?.destroy();
    this.controller = null;
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    if (!this.$.controls || old === value) return;
    if (name === "src" && value && this.controller) this.queueLoad();
    else if (name === "lang") this.applyLanguage();
    else if (name === "poster") this.video.poster = value ?? "";
    else if (name === "muted" && this.controller) this.controller.muted = value !== null;
    this.render();
  }

  private createController(): void {
    if (this.controller) return;
    const resume = this.hasAttribute("resume") ? { key: this.getAttribute("resume-key") ?? undefined } : false;
    this.controller = new LumenPlayer({
      video: this.video,
      frame: this,
      relay: this.hostRelay,
      engine: this.hostEngine,
      resume,
      onScreen: this.hostOnScreen,
      styledSubtitles: this.hostStyled,
      locale: this.lang || "en",
      words: this.labelWords(),
    });
    if (this.hasAttribute("muted")) this.controller.muted = true;
    this.wireController(this.controller);
    this.render();
  }

  private queueLoad(): void {
    if (this.loadQueued) return;
    this.loadQueued = true;
    queueMicrotask(() => {
      this.loadQueued = false;
      const player = this.controller;
      if (!player || !this.src) return;
      const start = this.getAttribute("start");
      const dialogue = this.getAttribute("dialogue");
      void player.load({
        src: this.src,
        title: this.getAttribute("title") ?? undefined,
        ...(start !== null && Number.isFinite(Number(start)) ? { startSeconds: Number(start) } : {}),
        ...(dialogue === "on" || dialogue === "strong" || dialogue === "off" ? { dialogue } : {}),
        subtitles: this.hostSubtitles,
      });
    });
  }

  // --- le DOM -----------------------------------------------------------------------------------

  private build(): void {
    if (!template) {
      template = document.createElement("template");
      template.innerHTML = `<style>${STYLES}</style>
<div class="stage" part="stage"><video part="video" playsinline webkit-playsinline preload="auto"></video></div>
<div class="subs" part="subtitles"><div class="line" hidden><p dir="auto"></p></div></div>
<div class="controls" part="controls">
  <div class="chrome">
    <div class="grad top fade"></div><div class="grad bottom fade"></div>
    <div class="top row-x" part="top">
      <div class="left">
        <button class="solo glass fade close hide" data-liquid data-k="close">${ICONS.close}</button>
        <div class="pill glass fade" data-liquid>
          <button class="btn pip" data-k="pip">${ICONS.pip}</button>
        </div>
      </div>
      <div class="pill glass fade volume" data-liquid>
        <button class="btn mute" data-k="mute"><span class="icon-swap">${ICONS.volume}${ICONS.muted}</span></button>
        <input class="vol" type="range" min="0" max="1" step="0.05" />
      </div>
    </div>
    <div class="center" part="center">
      <div class="burst" hidden aria-hidden="true"></div>
      <button class="skip back glass fade" data-liquid data-k="back"></button>
      <button class="main glass fade" data-liquid data-k="play"><span class="icon-swap">${ICONS.play}${ICONS.pause}</span></button>
      <button class="skip forward glass fade" data-liquid data-k="forward"></button>
    </div>
    <div class="onscreen row-x" part="onscreen" hidden>
      <button class="solo glass fade toggle" data-liquid data-k="onscreen" aria-expanded="false"><span class="icon-swap">${ICONS.people}${ICONS.close}</span></button>
      <div class="body" hidden><span class="label fade"></span><div class="people"></div></div>
    </div>
    <div class="bottom row-x" part="bottom">
      <div class="line1">
        <h2 class="title fade" part="title"></h2>
        <div class="pill glass fade actions" data-liquid>
          <button class="btn audio" data-k="audio" aria-haspopup="menu" aria-expanded="false">${ICONS.audio}</button>
          <button class="btn subtitles" data-k="subtitles" aria-haspopup="menu" aria-expanded="false">${ICONS.captions}</button>
          <button class="btn settings" data-k="settings" aria-haspopup="menu" aria-expanded="false">${ICONS.more}</button>
          <button class="btn fullscreen" data-k="fullscreen"><span class="icon-swap">${ICONS.maximize}${ICONS.minimize}</span></button>
        </div>
      </div>
      <div class="seekrow">
        <span class="time left fade" aria-hidden="true">0:00</span>
        <div class="seek fade" part="seekbar" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0">
          <div class="rail"><div class="buffered"></div><div class="played"></div></div>
          <div class="bubble" hidden></div>
        </div>
        <span class="time remaining fade" aria-hidden="true"><span class="rem">0:00</span><span class="ends"></span></span>
      </div>
    </div>
  </div>
  <div class="menu" part="menu" role="menu" hidden data-liquid="menu"></div>
</div>
<div class="thread" hidden></div>
<div class="wheel" hidden>${ICONS.loader}</div>
<div class="notice" hidden role="status"></div>
<div class="error" part="error" hidden role="alert"></div>
<div class="sr" aria-live="polite"></div>`;
    }
    this.root.appendChild(template.content.cloneNode(true));
    const pick = (selector: string) => this.root.querySelector(selector) as HTMLElement;
    Object.assign(this.$, {
      controls: pick(".controls"),
      line: pick(".line"),
      lineText: pick(".line p"),
      top: pick(".top.row-x"),
      bottom: pick(".bottom.row-x"),
      line1: pick(".line1"),
      center: pick(".center"),
      burst: pick(".burst"),
      back: pick(".skip.back"),
      forward: pick(".skip.forward"),
      play: pick(".main"),
      title: pick(".title"),
      actions: pick(".actions"),
      audio: pick(".btn.audio"),
      subtitles: pick(".btn.subtitles"),
      settings: pick(".btn.settings"),
      fullscreen: pick(".btn.fullscreen"),
      pip: pick(".btn.pip"),
      close: pick(".close"),
      volumePill: pick(".volume"),
      mute: pick(".mute"),
      vol: pick(".vol"),
      seek: pick(".seek"),
      played: pick(".played"),
      buffered: pick(".buffered"),
      bubble: pick(".bubble"),
      elapsed: pick(".time.left"),
      remaining: pick(".rem"),
      ends: pick(".ends"),
      menu: pick(".menu"),
      onscreen: pick(".onscreen"),
      onscreenToggle: pick(".onscreen .toggle"),
      onscreenBody: pick(".onscreen .body"),
      onscreenLabel: pick(".onscreen .label"),
      people: pick(".people"),
      thread: pick(".thread"),
      wheel: pick(".wheel"),
      notice: pick(".notice"),
      error: pick(".error"),
      live: pick("[aria-live]"),
    });
    this.video = this.root.querySelector("video")!;
    this.video.poster = this.getAttribute("poster") ?? "";
    this.$.back.innerHTML = skipIcon("back", this.step);
    this.$.forward.innerHTML = skipIcon("forward", this.step);
    // iOS ignore le volume d'un élément (lecture seule, réglé par les boutons de l'appareil) : le curseur n'y aurait aucun effet.
    const probe = document.createElement("audio");
    probe.volume = 0.5;
    this.volumeFixed = probe.volume !== 0.5;
  }

  private applyLanguage(): void {
    this.texts = stringsFor(this.lang || document.documentElement.lang || "en", this.overrides);
    this.setAttribute("aria-label", this.getAttribute("title") || this.texts.player);
    this.controller?.setLabels(this.lang || document.documentElement.lang || "en", this.labelWords());
    if (this.$.controls) this.render();
  }

  private labelWords() {
    const t = this.texts;
    return { unknownLanguage: t.unknownLanguage, forced: t.forced, hearingImpaired: t.hearingImpaired, imageSubtitle: t.imageSubtitle, track: t.track };
  }

  // --- rendu ------------------------------------------------------------------------------------

  private render(): void {
    const p = this.controller;
    const t = this.texts;
    const $ = this.$;
    if (!$.controls) return;
    const state: PlayerState = p?.state ?? "idle";
    const paused = !p || p.paused || state === "ended" || state === "idle";
    const busy = state === "opening" || state === "waiting" || state === "switching";
    const controls = $.controls;
    controls.classList.toggle("hidden", this.chromeHidden);
    controls.classList.toggle("playing", !paused);
    // Une erreur ou un autre lecteur : plus rien à commander ici, et le trio chevaucherait le message.
    controls.classList.toggle("over", state === "error" || state === "handed-over");
    controls.classList.toggle("busy", state === "switching" || (state === "waiting" && this.burstQuiet()));

    this.label($.play, state === "ended" ? t.replay : paused ? t.play : t.pause);
    this.swap($.play, paused ? 0 : 1);
    this.label($.back, t.backBy.replace("{s}", String(this.step)));
    this.label($.forward, t.forwardBy.replace("{s}", String(this.step)));
    $.back.classList.toggle("hide", this.hides("seek-buttons"));
    $.forward.classList.toggle("hide", this.hides("seek-buttons"));
    // Une ouverture : la roue (ou le fil) à la place du trio, qui reviendrait sans rien pouvoir faire.
    $.center.style.visibility = state === "opening" ? "hidden" : "";

    const title = this.getAttribute("title") ?? "";
    $.title.textContent = title;
    $.title.hidden = !title || this.hides("title");

    const audio = p?.audioTracks ?? [];
    const subs = p?.subtitleTracks ?? [];
    this.label($.audio, t.audio);
    $.audio.classList.toggle("hide", this.hides("audio") || (audio.length < 2 && !(p?.dialogueCapable && !this.hides("dialogue"))));
    this.label($.subtitles, t.subtitles);
    $.subtitles.classList.toggle("hide", this.hides("subtitles") || subs.length === 0);
    $.subtitles.toggleAttribute("data-active", p?.currentSubtitle !== null && p?.currentSubtitle !== undefined);
    this.label($.settings, t.settings);
    $.settings.classList.toggle("hide", this.hides("settings") || this.hides("speed"));
    const fs = !!p?.fullscreen;
    this.label($.fullscreen, fs ? t.exitFullscreen : t.fullscreen);
    this.swap($.fullscreen, fs ? 1 : 0);
    $.fullscreen.classList.toggle("hide", this.hides("fullscreen") || !p || p.fullscreenMode === "none");
    const pip = !!p?.pictureInPicture;
    this.label($.pip, pip ? t.exitPip : t.pip);
    $.pip.toggleAttribute("data-active", pip);
    $.pip.setAttribute("aria-pressed", String(pip));
    $.pip.classList.toggle("hide", this.hides("pip") || !p?.canPictureInPicture);
    this.label($.close, t.close);
    $.close.classList.toggle("hide", !this.hasAttribute("closable"));

    const muted = !p || p.muted || p.volume === 0;
    this.label($.mute, muted ? t.unmute : t.mute);
    this.swap($.mute, muted ? 1 : 0);
    const vol = $.vol as HTMLInputElement;
    vol.value = String(muted ? 0 : (p?.volume ?? 1));
    vol.setAttribute("aria-label", t.volume);
    $.volumePill.classList.toggle("fixed", this.volumeFixed);
    $.volumePill.style.display = this.hides("volume") ? "none" : "";

    this.label($.seek, t.seek);
    $.elapsed.style.visibility = this.hides("time") ? "hidden" : "";
    this.renderTime();
    this.renderOnScreen();
    this.renderWaiting(busy, state);
    this.renderError(state);
    this.layout();
  }

  private label(node: HTMLElement, text: string): void {
    if (node.getAttribute("aria-label") !== text) node.setAttribute("aria-label", text);
    // Le nom au survol aussi, comme une bulle native ; jamais seul porteur du nom (l'`aria-label` l'est).
    if (node.title !== text) node.title = text;
  }

  /** Deux icônes superposées : celle qui part tourne et rétrécit, l'autre arrive (transitions CSS, interrompues sans saut). */
  private swap(node: HTMLElement, shown: number): void {
    const icons = node.querySelectorAll(":scope .icon-swap > svg");
    icons.forEach((icon, i) => icon.classList.toggle("away", i !== shown));
  }

  private renderTime(): void {
    const p = this.controller;
    const $ = this.$;
    const t = this.texts;
    const duration = p?.duration ?? 0;
    const shown = this.dragging ? this.dragging.value : (this.seekTarget ?? p?.position ?? 0);
    const ratio = duration > 0 ? Math.min(1, shown / duration) : 0;
    $.played.style.width = `${ratio * 100}%`;
    const end = p?.buffered.find((r) => r.start <= shown + 0.5 && r.end >= shown)?.end ?? 0;
    $.buffered.style.width = duration > 0 ? `${Math.min(1, end / duration) * 100}%` : "0";
    $.elapsed.textContent = formatTime(shown);
    const left = Math.max(0, duration - shown);
    // Le signe moins typographique (U+2212), absent sous une seconde : « −0:00 » ne veut rien dire.
    $.remaining.textContent = left >= 1 ? `\u2212${formatTime(left)}` : "0:00";
    $.remaining.parentElement!.style.visibility = this.hides("remaining") ? "hidden" : "";
    const rate = p?.playbackRate ?? 1;
    const endsAt = duration > 0 && left > 60 && !this.hides("ends-at") ? new Date(Date.now() + (left / rate) * 1000) : null;
    $.ends.textContent = endsAt ? t.endsAt.replace("{t}", new Intl.DateTimeFormat(this.lang || undefined, { hour: "2-digit", minute: "2-digit" }).format(endsAt)) : "";
    $.seek.setAttribute("aria-valuemax", String(Math.round(duration)));
    $.seek.setAttribute("aria-valuenow", String(Math.round(shown)));
    $.seek.setAttribute("aria-valuetext", t.seekValue.replace("{t}", formatTime(shown)).replace("{d}", formatTime(duration)));
  }

  private renderWaiting(busy: boolean, state: PlayerState): void {
    // Portrait au doigt : la roue au centre (une encoche mangerait le fil du haut) ; ailleurs le fil. Une reconstruction garde le bouton
    // lecture touchable, entouré de son anneau. Tous apparaissent après 150 ms (CSS), pour ne rien faire clignoter.
    const portraitTouch = typeof matchMedia === "function" && matchMedia("(orientation: portrait) and (pointer: coarse)").matches;
    const show = (state === "opening" || (state === "waiting" && this.burstQuiet())) && state !== ("switching" as PlayerState);
    this.$.thread.hidden = !show || portraitTouch;
    this.$.wheel.hidden = !show || !portraitTouch;
    void busy;
  }

  private renderError(state: PlayerState): void {
    const p = this.controller;
    const t = this.texts;
    const box = this.$.error;
    const error = p?.error;
    if (state === "error" && error) {
      if (box.dataset.code === error.code && !box.hidden) return;
      box.dataset.code = error.code;
      box.innerHTML = `${ICONS.alert}<h2></h2><p></p><div class="actions"></div>`;
      box.querySelector("h2")!.textContent = t.errorTitle;
      box.querySelector("p")!.textContent = t.errors[error.code] ?? t.errors.default;
      if (error.retry) {
        const retry = el("button", { class: "primary" });
        retry.textContent = t.retry;
        retry.addEventListener("click", () => void p.retry());
        box.querySelector(".actions")!.appendChild(retry);
      }
      box.hidden = false;
      this.closeMenu(false);
      this.announce(box.querySelector("p")!.textContent ?? "");
      box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: reducedMotion() ? 0 : 200, easing: "ease-out" });
    } else if (state === "handed-over") {
      box.dataset.code = "handed-over";
      box.innerHTML = "<p></p>";
      const line = box.querySelector("p")!;
      line.textContent = t.handedOver;
      line.style.color = "inherit";
      box.hidden = false;
    } else {
      box.hidden = true;
      delete box.dataset.code;
    }
  }

  private renderLine(): void {
    const line = this.controller?.subtitleLine ?? null;
    this.$.line.hidden = !line;
    this.$.line.classList.toggle("top", !!line?.top);
    if (line) this.$.lineText.textContent = line.text;
    // Sa hauteur décide de la place qu'elle prend au-dessus des commandes : remesurer à chaque réplique.
    this.layout();
  }

  // --- disposition mesurée ----------------------------------------------------------------------

  /**
   * La place de la réplique et d'« À l'écran », mesurée à chaque changement (taille, commandes, réplique, rangée ouverte).
   *
   * Comme dans Laterna : la réplique remonte de `bord − repos`, le bord étant le haut du titre et de la pilule ; « À l'écran » se
   * pose au-dessus du titre et s'arrête 16 px avant le trio quand il est à sa hauteur (`useOnScreenPlacement` de Laterna : couché,
   * la rangée passait sous −10 / lecture / +10). Plus que Laterna : la réplique ne touche jamais le trio ni « À l'écran ». Elle reste
   * posée sur le titre et se réduit (un `scale`, rien que le compositeur) juste assez pour passer à côté ou en dessous de chacun.
   * Sans cela, couché sur un téléphone, deux lignes passaient derrière le trio (47 px de chevauchement mesurés à 740×360), et
   * au-dessus d'« À l'écran » ouvert, il ne restait plus aucune place.
   *
   * Jamais écrite sous 12 px CSS (`MIN_LINE_PX`) : réduite à 0,35, la réplique tombait à 4 px dans un lecteur de 358 × 201, illisible.
   * Si elle ne tient pas à cette taille sous le trio, elle passe en haut, entre les boutons du haut ou sous eux ; si elle n'y tient pas
   * non plus, elle garde sa taille et se cache le temps que les commandes restent affichées (`veiled`), plutôt que de paraître
   * minuscule ou de recouvrir un bouton.
   */
  private layout(): void {
    const host = this.getBoundingClientRect();
    if (!host.height) return;
    const H = host.height;
    const line1 = this.$.line1.getBoundingClientRect();
    const floor = line1.top - host.top;
    // 4 px au-dessus du titre et de la pilule : sous Firefox, les jambages d'une ligne posée pile sur le bord la touchaient.
    const seat = floor - 4;
    const onscreen = this.$.onscreen;
    const rowBottom = H - (H - floor + 10);
    onscreen.style.bottom = `${H - floor + 10}px`;
    // Tout en px depuis le coin haut gauche de l'élément, sur les places d'arrivée : rien de ce qui glisse ou gonfle n'entre en compte.
    const c = this.$.center.getBoundingClientRect();
    const center = { left: c.left - host.left, right: c.right - host.left, top: c.top - host.top, bottom: c.bottom - host.top };
    const people = this.$.people;
    const pillsTop = rowBottom - (people.offsetHeight || 44);
    people.style.maxWidth = center.top < rowBottom && center.bottom > pillsTop ? `${Math.max(120, center.left - 16 - people.getBoundingClientRect().left + host.left)}px` : "";

    const rest = Math.max(12, H * 0.065);
    // Le bas des pilules du haut, pas celui de leur rangée : sa boîte compte ses marges (140 px de haut pour des pilules de 52).
    let topEdge = 0;
    let topRowTop = Infinity;
    const topPills: Box[] = [];
    for (const pill of this.$.top.querySelectorAll<HTMLElement>(".pill, .solo")) {
      const b = pill.getBoundingClientRect();
      if (!b.height) continue;
      topEdge = Math.max(topEdge, b.bottom - host.top + 8);
      topRowTop = Math.min(topRowTop, b.top - host.top);
      topPills.push({ left: b.left - host.left, right: b.right - host.left, top: b.top - host.top, bottom: b.bottom - host.top });
    }
    let lift = 0;
    let fit = 1;
    let flip = false;
    let liftTop = Math.max(0, topEdge - rest);
    let veiled = false;
    const text = this.$.lineText;
    const w = text.offsetWidth;
    const h = text.offsetHeight;
    if (!this.chromeHidden && w && h && !this.$.line.classList.contains("top")) {
      const cx = text.offsetLeft + w / 2;
      const obstacles = [center];
      let rowTop = Infinity;
      if (!onscreen.hidden) {
        const top = rowBottom - onscreen.offsetHeight;
        for (const part of [this.$.onscreenToggle, this.$.onscreenBody]) {
          if (part.hidden || !part.offsetWidth) continue;
          const o = { left: part.offsetLeft, right: part.offsetLeft + part.offsetWidth, top: top + part.offsetTop, bottom: top + part.offsetTop + part.offsetHeight };
          obstacles.push(o);
          rowTop = Math.min(rowTop, o.top);
        }
      }
      const GAP = 8;
      // Passer à côté : la demi-largeur jusqu'au bord le plus proche, impossible si l'obstacle couvre le milieu.
      const beside = (o: Box) => (o.left > cx ? (2 * (o.left - GAP - cx)) / w : o.right < cx ? (2 * (cx - o.right - GAP)) / w : 0);
      // Posée par son bas sur `base` : la plus grande réduction qui ne touche rien au-dessus de `base`.
      // Ni au-dessus de la rangée du haut (posée en bas), ni sur le titre (posée en haut) : une longue réplique posée au-dessus
      // d'« À l'écran » ouvert sortait du cadre par le haut (−62 px mesurés à 358 × 201).
      const resting = (base: number) => {
        let f = Math.max(0, (base - topEdge) / h);
        for (const o of obstacles) if (o.top - GAP < base) f = Math.min(f, Math.max(0, beside(o), (base - o.bottom - GAP) / h));
        return f;
      };
      // En haut, posée par son haut sous la rangée du haut : la même chose vers le bas.
      const hanging = (base: number) => {
        let f = Math.max(0, (seat - GAP - base) / h);
        for (const o of obstacles) if (o.bottom + GAP > base) f = Math.min(f, Math.max(0, beside(o), (o.top - GAP - base) / h));
        return f;
      };
      // Sur le titre d'abord, comme dans Laterna ; au-dessous de trois quarts de sa taille, on ne la lit plus bien : une autre place
      // si elle la garde plus grande, au-dessus d'« À l'écran » ouvert (la règle de Laterna) ou en haut, sous la rangée du haut.
      const places = [{ base: seat, f: resting(seat), flip: false }];
      if (places[0].f < 0.75) {
        if (rowTop < seat) places.push({ base: rowTop - GAP, f: resting(rowTop - GAP), flip: false });
        // En haut, entre les boutons du haut (à leur hauteur, à côté d'eux), puis sous eux.
        if (topRowTop < Infinity) {
          obstacles.push(...topPills);
          places.push({ base: topRowTop, f: hanging(topRowTop), flip: true });
          obstacles.length -= topPills.length;
        }
        places.push({ base: topEdge, f: hanging(topEdge), flip: true });
      }
      // Seules comptent les places où elle reste lisible : 12 px au moins une fois réduite.
      const size = parseFloat(getComputedStyle(text).fontSize) || 16;
      const readable = places.filter((place) => place.f * size >= MIN_LINE_PX - 0.01);
      if (readable.length) {
        const best = readable.reduce((a, b) => (b.f > a.f + 0.05 ? b : a));
        fit = Math.min(1, best.f);
        flip = best.flip;
        lift = flip ? 0 : Math.max(0, H - rest - best.base);
        if (flip) liftTop = best.base - rest;
      } else veiled = true;
      // Posée en haut, elle passe au-dessus des commandes (voir styles) : un menu ouvert la recouvrirait à l'envers, elle s'efface.
      if (flip && this.menu) veiled = true;
    }
    this.$.line.classList.toggle("flip", flip);
    this.$.line.classList.toggle("veiled", veiled);
    this.style.setProperty("--_lift", `${lift}px`);
    this.style.setProperty("--_fit", String(Math.floor(fit * 1000) / 1000));
    this.style.setProperty("--_lift-top", `${this.chromeHidden ? 0 : liftTop}px`);
    this.controller?.setSubtitleMargin(this.chromeHidden ? 0 : Math.max(0, H - floor));
  }

  // --- masquage automatique ---------------------------------------------------------------------

  private holding(): boolean {
    const p = this.controller;
    if (!p) return true;
    const state = p.state;
    if (state !== "playing" && state !== "waiting") return true;
    if (this.menu || this.dragging) return true;
    // Le focus clavier dans les commandes les tient : on ne cache pas ce que quelqu'un parcourt à la touche Tab.
    const focused = this.root.activeElement as HTMLElement | null;
    return !!focused && focused.matches(":focus-visible") && this.$.controls.contains(focused);
  }

  private show(ms = HIDE_AFTER_PICTURE_MS): void {
    clearTimeout(this.hideTimer);
    if (this.chromeHidden) {
      this.chromeHidden = false;
      this.render();
    }
    this.hideTimer = window.setTimeout(() => this.hide(), ms);
  }

  private hide(force = false): void {
    clearTimeout(this.hideTimer);
    if (!force && this.holding()) return;
    if (this.chromeHidden) return;
    this.chromeHidden = true;
    this.closeMenu(false);
    this.render();
  }

  // --- événements -------------------------------------------------------------------------------

  private wireController(p: LumenPlayer): void {
    const { signal } = this.life;
    const opts = { signal };
    p.on("statechange", ({ state, previous }) => {
      if (state === "playing" && previous !== "waiting") this.show();
      if (state === "paused" || state === "ended" || state === "error") {
        clearTimeout(this.hideTimer);
        this.chromeHidden = false;
      }
      if (state === "switching") this.announce(this.texts.switching);
      this.render();
      this.reemit("statechange", { state, previous });
    }, opts);
    p.on("timeupdate", (detail) => {
      if (this.seekTarget !== null && Math.abs(p.position - this.seekTarget) < 1) this.seekTarget = null;
      this.renderTime();
      this.reemit("timeupdate", detail);
    }, opts);
    p.on("durationchange", () => this.renderTime(), opts);
    p.on("progress", () => this.renderTime(), opts);
    p.on("tracks", (detail) => {
      this.render();
      if (this.menu) this.renderMenu(this.menu.view);
      this.reemit("tracks", detail);
    }, opts);
    p.on("cue", (detail) => {
      this.renderLine();
      this.reemit("cue", detail);
    }, opts);
    for (const name of ["volumechange", "ratechange", "fullscreenchange", "pipchange", "subtitlestyle"] as const) {
      p.on(name, (detail) => {
        this.render();
        if (name === "subtitlestyle") this.style.setProperty("--_sub-scale", String(p.subtitleSize));
        if (this.menu && name !== "volumechange") this.renderMenu(this.menu.view);
        this.reemit(name, detail);
      }, opts);
    }
    p.on("audiochange", (detail) => {
      const track = p.audioTracks.find((a) => a.number === detail.number);
      if (track) this.announce(`${this.texts.audio}: ${track.label}`);
      this.render();
      this.reemit("audiochange", detail);
    }, opts);
    p.on("subtitlechange", (detail) => {
      const track = p.subtitleTracks.find((s) => s.id === detail.id);
      this.announce(`${this.texts.subtitles}: ${track?.label ?? this.texts.off}`);
      this.render();
      this.renderLine();
      this.reemit("subtitlechange", detail);
    }, opts);
    p.on("dialoguechange", (detail) => {
      this.announce(`${this.texts.dialogue}: ${this.dialogueWord(detail.mode)}`);
      if (this.menu) this.renderMenu(this.menu.view);
      this.reemit("dialoguechange", detail);
    }, opts);
    p.on("onscreen", (detail) => {
      this.renderOnScreen();
      this.reemit("onscreen", detail);
    }, opts);
    p.on("warning", (warning) => {
      this.notice(this.texts.warnings[warning.code]);
      this.reemit("warning", warning);
    }, opts);
    p.on("error", (detail) => this.reemit("error", detail), opts);
    p.on("fallback", (detail) => this.reemit("fallback", detail), opts);
    p.on("recovering", (detail) => this.reemit("recovering", detail), opts);
    p.on("preempted", () => this.reemit("preempted", undefined), opts);
  }

  private reemit(name: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(`lumen-${name}`, { detail, bubbles: true, composed: true }));
  }

  private announce(text: string): void {
    const live = this.$.live;
    live.textContent = "";
    // Vidée puis remplie au tour suivant : un lecteur d'écran ne relit pas une région dont le texte n'a pas changé.
    requestAnimationFrame(() => (live.textContent = text));
  }

  private notice(text: string): void {
    const box = this.$.notice;
    box.textContent = text;
    box.hidden = false;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => (box.hidden = true), 4_000);
  }

  private listen(): void {
    const { signal } = this.life;
    const $ = this.$;
    const controls = $.controls;

    // Les boutons, par leur `data-k`.
    this.root.addEventListener(
      "click",
      (event) => {
        const button = (event.target as Element).closest<HTMLElement>("[data-k]");
        if (!button || !controls.contains(button)) return;
        event.stopPropagation();
        this.press(button.dataset.k!, button);
      },
      { signal }
    );
    // Un bouton ne prend pas le focus à la souris : Espace reste lecture/pause au lieu de répéter le dernier bouton cliqué.
    this.root.addEventListener(
      "mousedown",
      (event) => {
        if ((event.target as Element).closest("button")) event.preventDefault();
      },
      { signal }
    );

    // Toute action sur une commande relance un décompte long.
    for (const row of [$.top, $.bottom, $.center, $.menu, $.onscreen]) row.addEventListener("pointerdown", () => this.show(HIDE_AFTER_CONTROL_MS), { signal, capture: true });

    // L'image vide : la souris met en pause tout de suite, le doigt montre ou cache ; un double clic met en plein écran.
    controls.addEventListener(
      "pointerdown",
      (event) => {
        this.downType = event.pointerType;
        this.downOnBackground = !this.interactive(event.target);
        if (this.menu && !$.menu.contains(event.target as Node) && !this.menu.opener.contains(event.target as Node)) {
          // Hors du menu : il se ferme dès l'appui, et le clic qui suit est avalé pour ne rien actionner dessous.
          this.closeMenu(true);
          const swallow = (e: Event) => {
            e.stopPropagation();
            e.preventDefault();
          };
          controls.addEventListener("click", swallow, { capture: true, once: true });
          setTimeout(() => controls.removeEventListener("click", swallow, { capture: true }), 600);
          this.downOnBackground = false;
        }
        if (this.downOnBackground && event.pointerType !== "mouse") this.swipe = { x: event.clientX, y: event.clientY, t: event.timeStamp };
      },
      { signal }
    );
    controls.addEventListener(
      "pointerup",
      (event) => {
        const swipe = this.swipe;
        this.swipe = null;
        if (!swipe || this.chromeHidden) return;
        const dx = event.clientX - swipe.x;
        const dy = event.clientY - swipe.y;
        // Un glissement vertical franc sur l'image ouvre (vers le haut) ou ferme (vers le bas) « À l'écran ».
        if (Math.abs(dy) >= 50 && Math.abs(dy) >= 1.5 * Math.abs(dx) && event.timeStamp - swipe.t < 600 && this.lastPeople.length) {
          this.setOnScreen(dy < 0);
          this.downOnBackground = false;
        }
      },
      { signal }
    );
    controls.addEventListener(
      "click",
      (event) => {
        if (!this.downOnBackground || this.interactive(event.target)) return;
        if (this.downType === "mouse") {
          if (event.detail > 2) return;
          void this.controller?.togglePlay();
          this.show();
        } else if (this.chromeHidden) this.show();
        else this.hide(true);
      },
      { signal }
    );
    controls.addEventListener(
      "dblclick",
      (event) => {
        if (this.downType === "mouse" && !this.interactive(event.target) && !this.hides("fullscreen")) void this.controller?.toggleFullscreen();
      },
      { signal }
    );
    // Seule une souris qui bouge rappelle les commandes ; qui quitte l'élément les cache aussitôt.
    this.addEventListener("pointermove", (event) => event.pointerType === "mouse" && this.show(), { signal });
    this.addEventListener("pointerleave", (event) => event.pointerType === "mouse" && !this.dragging && this.hide(), { signal });
    this.addEventListener("focusin", () => this.show(HIDE_AFTER_CONTROL_MS), { signal });
    this.addEventListener("keydown", (event) => this.key(event), { signal });

    // Le volume.
    $.vol.addEventListener(
      "input",
      () => {
        if (this.controller) this.controller.volume = Number(($.vol as HTMLInputElement).value);
      },
      { signal }
    );

    this.listenSeekbar();
    $.people.addEventListener("wheel", (event) => {
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        $.people.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    }, { signal, passive: false });
  }

  private interactive(target: EventTarget | null): boolean {
    return !!(target as Element | null)?.closest?.("button, input, a, [role=slider], .menu, .pill, .person, .people");
  }

  private press(key: string, button: HTMLElement): void {
    const p = this.controller;
    if (!p) return;
    switch (key) {
      case "play":
        void p.togglePlay();
        break;
      case "back":
      case "forward":
        this.skip(key === "back" ? -this.step : this.step, button);
        break;
      case "mute":
        if (p.muted || p.volume === 0) {
          p.muted = false;
          if (p.volume === 0) p.volume = 0.5;
        } else p.muted = true;
        break;
      case "fullscreen":
        void p.toggleFullscreen();
        break;
      case "pip":
        void p.togglePictureInPicture();
        break;
      case "audio":
      case "subtitles":
      case "settings":
        if (this.menu?.name === key) this.closeMenu(true);
        else this.openMenu(key, button);
        break;
      case "onscreen":
        this.setOnScreen(!this.onScreenOpen);
        break;
      case "close":
        this.reemit("close", undefined);
        break;
    }
  }

  private key(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const p = this.controller;
    if (!p) return;
    const target = event.composedPath()[0] as HTMLElement;
    if (this.menu && this.$.menu.contains(target)) return this.menuKey(event);
    const onButton = target?.matches?.("button");
    const onSlider = target === this.$.seek;
    const onRange = target === this.$.vol;
    let handled = true;
    switch (event.key) {
      case " ":
      case "Enter":
        if (onButton || (event.key === "Enter" && onSlider)) return;
        if (!event.repeat) void p.togglePlay();
        break;
      case "k":
      case "K":
      case "MediaPlayPause":
        if (!event.repeat) void p.togglePlay();
        break;
      case "ArrowLeft":
      case "ArrowRight":
      case "j":
      case "J":
      case "l":
      case "L":
      case "MediaRewind":
      case "MediaFastForward": {
        if (onRange) return;
        const back = event.key === "ArrowLeft" || event.key === "j" || event.key === "J" || event.key === "MediaRewind";
        this.skip(back ? -this.step : this.step, back ? this.$.back : this.$.forward);
        break;
      }
      case "ArrowUp":
      case "ArrowDown":
        if (onRange) return;
        p.volume = Math.round((p.volume + (event.key === "ArrowUp" ? 0.05 : -0.05)) * 100) / 100;
        break;
      case "Home":
      case "End":
      case "PageUp":
      case "PageDown":
        if (!onSlider) return;
        void this.seekTo(event.key === "Home" ? 0 : event.key === "End" ? p.duration - 1 : (this.seekTarget ?? p.position) + (event.key === "PageUp" ? 60 : -60));
        break;
      case "m":
      case "M":
        p.muted = !p.muted;
        break;
      case "f":
      case "F":
        if (!this.hides("fullscreen")) void p.toggleFullscreen();
        break;
      case "c":
      case "C": {
        const first = p.subtitleTracks.find((s) => !s.forced) ?? p.subtitleTracks[0];
        p.selectSubtitle(p.currentSubtitle === null ? (first?.id ?? null) : null);
        break;
      }
      case "i":
      case "I":
        if (this.lastPeople.length) this.setOnScreen(!this.onScreenOpen);
        break;
      case "Escape":
        if (!this.menu) return;
        this.closeMenu(true);
        break;
      default:
        if (/^[0-9]$/.test(event.key) && p.duration > 0) void this.seekTo((p.duration * Number(event.key)) / 10);
        else handled = false;
    }
    if (handled) {
      event.preventDefault();
      this.show(HIDE_AFTER_CONTROL_MS);
    }
  }

  // --- sauts ------------------------------------------------------------------------------------

  private burstQuiet(): boolean {
    return performance.now() - this.burst.last > BURST_MS;
  }

  /** ±N secondes depuis la position voulue (la cible d'un saut en cours), pas celle de l'élément. */
  private skip(delta: number, button: HTMLElement): void {
    const p = this.controller;
    if (!p) return;
    const now = performance.now();
    const inBurst = now - this.burst.last < BURST_MS;
    this.burst.total = inBurst && Math.sign(this.burst.total) === Math.sign(delta) ? this.burst.total + delta : delta;
    this.burst.last = now;
    const target = Math.max(0, Math.min((this.seekTarget ?? p.position) + delta, Math.max(0, p.duration - 0.5)));
    this.seekTarget = target;
    this.renderTime();
    // La flèche fait un tour autour du nombre immobile : un peu plus d'un tour, puis elle se pose.
    if (!reducedMotion()) {
      const turn = delta < 0 ? -1 : 1;
      button.querySelector(".spin")?.animate([{ transform: "rotate(0deg)" }, { transform: `rotate(${380 * turn}deg)`, offset: 0.7 }, { transform: `rotate(${360 * turn}deg)` }], { duration: 520, easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" });
    }
    const buffered = p.buffered.some((r) => r.start <= target && target <= r.end);
    clearTimeout(this.burst.timer);
    // Dans une rafale, une cible hors tampon attend un instant de calme : dix appuis ne font pas dix sauts réels.
    if (inBurst && !buffered) this.burst.timer = window.setTimeout(() => void this.seekTo(target), BURST_SETTLE_MS);
    else void this.seekTo(target);
    if (inBurst) {
      const bubble = this.$.burst;
      const sign = this.burst.total < 0 ? "\u2212" : "+";
      bubble.textContent = `${sign}${formatTime(Math.abs(this.burst.total))}`;
      if (bubble.hidden) {
        bubble.hidden = false;
        bubble.style.animation = "none";
        void bubble.offsetWidth;
        bubble.style.animation = "";
      }
    }
    clearTimeout(this.burst.hideTimer);
    this.burst.hideTimer = window.setTimeout(() => {
      this.$.burst.hidden = true;
      this.render();
    }, BURST_MS + 200);
  }

  private async seekTo(seconds: number): Promise<void> {
    const p = this.controller;
    if (!p) return;
    this.seekTarget = Math.max(0, seconds);
    this.renderTime();
    await p.seek(seconds);
  }

  // --- barre de progression ---------------------------------------------------------------------

  private listenSeekbar(): void {
    const { signal } = this.life;
    const seek = this.$.seek;
    const valueAt = (x: number) => {
      const r = seek.getBoundingClientRect();
      return (Math.min(1, Math.max(0, (x - r.left) / r.width)) || 0) * (this.controller?.duration ?? 0);
    };
    const bubble = (value: number | null) => {
      const b = this.$.bubble;
      if (value === null) {
        b.hidden = true;
        return;
      }
      const duration = this.controller?.duration ?? 0;
      b.textContent = formatTime(value);
      b.hidden = false;
      const width = seek.getBoundingClientRect().width;
      const half = b.offsetWidth / 2;
      const x = duration > 0 ? (value / duration) * width : 0;
      b.style.left = `${Math.min(width - half, Math.max(half, x))}px`;
    };
    let ignoreMouseUntil = 0;
    seek.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 0 || !this.controller?.duration) return;
        if (event.pointerType === "mouse" && performance.now() < ignoreMouseUntil) return;
        seek.setPointerCapture(event.pointerId);
        const start = this.seekTarget ?? this.controller.position;
        // La souris saute au pixel ; le doigt glisse en relatif, comme sur une télécommande : le poser ne déplace rien.
        const value = event.pointerType === "mouse" ? valueAt(event.clientX) : start;
        this.dragging = { pointer: event.pointerType, startX: event.clientX, startValue: start, moved: event.pointerType === "mouse", value };
        seek.classList.add("dragging");
        bubble(value);
        this.renderTime();
        this.show(HIDE_AFTER_CONTROL_MS);
      },
      { signal }
    );
    seek.addEventListener(
      "pointermove",
      (event) => {
        const drag = this.dragging;
        if (!drag) {
          if (event.pointerType === "mouse") bubble(valueAt(event.clientX));
          return;
        }
        if (drag.pointer === "mouse") drag.value = valueAt(event.clientX);
        else {
          const dx = event.clientX - drag.startX;
          if (!drag.moved && Math.abs(dx) < TOUCH_SLOP_PX) return;
          drag.moved = true;
          const width = seek.getBoundingClientRect().width || 1;
          drag.value = Math.min(this.controller?.duration ?? 0, Math.max(0, drag.startValue + (dx / width) * (this.controller?.duration ?? 0)));
        }
        bubble(drag.value);
        this.renderTime();
      },
      { signal }
    );
    const release = (event: PointerEvent, cancelled: boolean) => {
      const drag = this.dragging;
      if (!drag) return;
      this.dragging = null;
      seek.classList.remove("dragging");
      if (event.pointerType !== "mouse") ignoreMouseUntil = performance.now() + 800;
      bubble(null);
      // Un seul saut réel, au relâchement ; un toucher bref ne saute pas.
      if (!cancelled && drag.moved) void this.seekTo(drag.value);
      else this.renderTime();
      this.show(HIDE_AFTER_SEEKBAR_MS);
    };
    seek.addEventListener("pointerup", (e) => release(e, false), { signal });
    seek.addEventListener("pointercancel", (e) => release(e, true), { signal });
    seek.addEventListener("lostpointercapture", (e) => release(e, false), { signal });
    seek.addEventListener("pointerleave", (e) => !this.dragging && e.pointerType === "mouse" && bubble(null), { signal });
    seek.addEventListener("contextmenu", (e) => {
      if (this.dragging) {
        this.dragging = null;
        seek.classList.remove("dragging");
        bubble(null);
        this.renderTime();
        e.preventDefault();
      }
    }, { signal });
  }

  // --- « À l'écran » ----------------------------------------------------------------------------

  private renderOnScreen(): void {
    const p = this.controller;
    const people = p?.onScreenPeople ?? [];
    const $ = this.$;
    const state = p?.state;
    const show = !this.hides("onscreen") && people.length > 0 && state !== "opening" && state !== "switching" && state !== "error";
    $.onscreen.hidden = !show;
    this.label($.onscreenToggle, this.onScreenOpen ? this.texts.hideOnScreen : this.texts.onScreen);
    $.onscreenToggle.setAttribute("aria-expanded", String(this.onScreenOpen));
    this.swap($.onscreenToggle, this.onScreenOpen ? 1 : 0);
    $.onscreenLabel.textContent = this.texts.onScreen;
    if (people !== this.lastPeople) {
      this.lastPeople = people;
      this.fillPeople(people);
    }
  }

  private fillPeople(people: OnScreenPerson[]): void {
    const box = this.$.people;
    const before = new Map([...box.children].map((node) => [(node as HTMLElement).dataset.name, node as HTMLElement]));
    box.replaceChildren(
      ...people.map((person, i) => {
        const known = before.get(person.name);
        if (known) return known;
        const node = person.href ? el("a", { class: "person", href: person.href, target: "_blank", rel: "noopener" }) : el("span", { class: "person" });
        node.dataset.name = person.name;
        node.style.animationDelay = `${i * 40}ms`;
        const face = person.image ? el("img", { class: "face", src: person.image, alt: "" }) : el("span", { class: "face" });
        if (!person.image) face.textContent = person.name.split(/\s+/).map((w) => w[0] ?? "").slice(0, 2).join("").toUpperCase();
        const text = el("span");
        const name = el("span", { class: "name" });
        name.textContent = person.name;
        text.appendChild(name);
        if (person.role) {
          const role = el("span", { class: "role" });
          role.textContent = person.role;
          text.appendChild(role);
        }
        node.append(face, text);
        return node;
      })
    );
  }

  private setOnScreen(open: boolean): void {
    if (open === this.onScreenOpen) return;
    this.onScreenOpen = open;
    const body = this.$.onscreenBody;
    if (open) {
      body.hidden = false;
      // Chaque pilule glisse à son tour (40 ms de décalage) : animer le conteneur isolerait leur verre.
      [...this.$.people.children].forEach((node, i) => {
        const n = node as HTMLElement;
        n.style.animation = "none";
        void n.offsetWidth;
        n.style.animation = "";
        n.style.animationDelay = `${i * 40}ms`;
      });
      this.$.onscreenLabel.animate([{ opacity: 0, transform: "translateX(-16px)" }, { opacity: 1, transform: "none" }], { duration: reducedMotion() ? 0 : 360, easing: EASE_OUT });
    } else {
      const leaving = [this.$.onscreenLabel, ...this.$.people.children].map((node) =>
        (node as HTMLElement).animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(-12px)" }], { duration: reducedMotion() ? 0 : 180, easing: "ease-in", fill: "forwards" })
      );
      setTimeout(() => {
        if (!this.onScreenOpen) body.hidden = true;
        leaving.forEach((a) => a.cancel());
      }, reducedMotion() ? 0 : 200);
    }
    this.render();
  }

  // --- menus ------------------------------------------------------------------------------------

  private openMenu(name: MenuName, opener: HTMLElement): void {
    if (this.menu) this.closeMenu(false, true);
    const node = this.$.menu;
    // Un menu ne s'ouvre jamais sur des commandes cachées : la pilule d'où il naît doit être là (clavier, appel par l'API).
    this.show(HIDE_AFTER_CONTROL_MS);
    this.menu = { name, view: name, opener, node };
    this.layout();
    opener.setAttribute("aria-expanded", "true");
    node.hidden = false;
    this.renderMenu(name);
    this.placeMenu();
    this.animateMenuOpen();
    clearTimeout(this.hideTimer);
    const checked = node.querySelector<HTMLElement>('[aria-checked="true"]') ?? node.querySelector<HTMLElement>("[role^=menuitem]");
    // La ligne cochée amenée dans le cadre par `scrollTop` (jamais `scrollIntoView`, qui ferait défiler la page de l'hôte).
    const list = node.querySelector<HTMLElement>(".list");
    if (checked && list) list.scrollTop = Math.max(0, checked.offsetTop - list.clientHeight / 2);
    checked?.focus({ preventScroll: true });
  }

  /** Coin bas-droit du menu sur celui de la pilule d'actions : il naît d'elle et la recouvre. */
  private placeMenu(): void {
    const host = this.getBoundingClientRect();
    const pill = this.$.actions.getBoundingClientRect();
    const node = this.$.menu;
    node.style.right = `${host.right - pill.right}px`;
    node.style.bottom = `${host.bottom - pill.bottom}px`;
    node.style.maxHeight = `${Math.max(120, Math.min(280, pill.bottom - host.top - 16))}px`;
  }

  /**
   * La surface naît découpée à la forme exacte de la pilule et s'ouvre vers le haut et la gauche sur un ressort ; son dépassement
   * devient une légère échelle depuis le coin bas-droit, et elle s'allonge vers le haut (3 % au plus) au rythme de la vitesse du
   * ressort. Découpe et forme dans une seule animation, à la même cadence ; le contenu apparaît en fondu, à sa place.
   */
  private animateMenuOpen(): void {
    const node = this.$.menu;
    const pill = this.$.actions;
    pill.classList.add("menu-cover");
    if (reducedMotion()) return;
    const m = node.getBoundingClientRect();
    const r = pill.getBoundingClientRect();
    const top0 = Math.max(0, r.top - m.top);
    const left0 = Math.max(0, r.left - m.left);
    const radius0 = r.height / 2;
    const frames = springFrames(MENU_SPRING);
    const speeds = frames.map((x, i) => (i === 0 ? 0 : x - frames[i - 1]));
    const top = Math.max(...speeds) || 1;
    const keyframes = frames.map((x, i) => {
      const t = Math.min(1, x);
      const pop = 1 + Math.max(0, x - 1) * 0.5;
      const stretch = Math.max(0, speeds[i] / top) * 0.03;
      return {
        clipPath: `inset(${(top0 * (1 - t)).toFixed(1)}px 0px 0px ${(left0 * (1 - t)).toFixed(1)}px round ${(radius0 + (MENU_RADIUS - radius0) * t).toFixed(1)}px)`,
        transform: `scale(${(pop * (1 - stretch / 2)).toFixed(4)}, ${(pop * (1 + stretch)).toFixed(4)})`,
      };
    });
    node.animate(keyframes, { duration: (frames.length - 1) * (1000 / 60), easing: "linear" });
    this.fadeContent(node);
  }

  private fadeContent(node: HTMLElement): void {
    if (reducedMotion()) return;
    node.querySelector(".head")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, delay: 30, easing: "ease-out", fill: "backwards" });
    [...node.querySelectorAll(".list > *")].slice(0, 8).forEach((row, i) => (row as HTMLElement).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, delay: 50 + 18 * i, easing: "ease-out", fill: "backwards" }));
  }

  /**
   * Le vrai menu part tout de suite (le focus revient au bouton, le clavier reste juste) ; une copie inerte se referme à sa place vers
   * la pilule en 180 ms, depuis la forme qu'elle avait atteinte : refermer pendant l'ouverture repart d'où elle en est.
   */
  private closeMenu(restoreFocus: boolean, instant = false): void {
    const menu = this.menu;
    if (!menu) return;
    this.menu = null;
    this.layout();
    const node = menu.node;
    menu.opener.setAttribute("aria-expanded", "false");
    const pill = this.$.actions;
    if (!instant && !reducedMotion() && node.isConnected) {
      const style = getComputedStyle(node);
      const ghost = node.cloneNode(true) as HTMLElement;
      ghost.setAttribute("aria-hidden", "true");
      ghost.inert = true;
      ghost.removeAttribute("role");
      ghost.style.clipPath = style.clipPath;
      ghost.style.transform = style.transform;
      node.after(ghost);
      const m = node.getBoundingClientRect();
      const r = pill.getBoundingClientRect();
      const end = `inset(${Math.max(0, r.top - m.top).toFixed(1)}px 0px 0px ${Math.max(0, r.left - m.left).toFixed(1)}px round ${(r.height / 2).toFixed(1)}px)`;
      const from = style.clipPath && style.clipPath !== "none" ? style.clipPath : `inset(0px 0px 0px 0px round ${MENU_RADIUS}px)`;
      ghost.animate([{ clipPath: from, transform: style.transform === "none" ? "none" : style.transform }, { clipPath: end, transform: "none" }], { duration: 180, easing: "cubic-bezier(0.3, 0, 0.2, 1)", fill: "forwards" });
      ghost.querySelectorAll(".head, .list").forEach((part) => (part as HTMLElement).animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90, fill: "forwards" }));
      setTimeout(() => {
        pill.classList.remove("menu-cover");
        pill.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 110, easing: "ease-out" });
        ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, fill: "forwards" }).onfinish = () => ghost.remove();
      }, 120);
    } else pill.classList.remove("menu-cover");
    node.getAnimations().forEach((a) => a.cancel());
    node.hidden = true;
    node.replaceChildren();
    if (restoreFocus) menu.opener.focus({ preventScroll: true });
    this.show(HIDE_AFTER_CONTROL_MS);
  }

  private menuKey(event: KeyboardEvent): void {
    const node = this.$.menu;
    const items = [...node.querySelectorAll<HTMLElement>("[role^=menuitem], .back, .stepper button")].filter((n) => !n.closest("[hidden]"));
    const index = items.indexOf(event.composedPath()[0] as HTMLElement);
    const focus = (i: number) => items[(i + items.length) % items.length]?.focus({ preventScroll: true });
    switch (event.key) {
      case "ArrowDown":
        focus(index + 1);
        break;
      case "ArrowUp":
        focus(index - 1);
        break;
      case "Home":
        focus(0);
        break;
      case "End":
        focus(items.length - 1);
        break;
      case "Escape":
        this.closeMenu(true);
        break;
      case "ArrowLeft":
        if (this.menu && this.menu.view !== this.menu.name) this.goTo(this.menu.name);
        else return;
        break;
      case "Tab":
        this.closeMenu(true);
        return;
      default:
        return;
    }
    event.preventDefault();
    this.show(HIDE_AFTER_CONTROL_MS);
  }

  /** Une autre vue dans la même surface : si elle grandit, elle se déroule vers le haut ; la liste arrive en fondu, 4 px plus bas. */
  private goTo(view: ViewName): void {
    if (!this.menu) return;
    const node = this.$.menu;
    const before = node.getBoundingClientRect().height;
    this.menu.view = view;
    // Comme Laterna : seule la liste entre en fondu (160 ms, sans délai), d'un même pas que la surface qui se déroule. Le fondu
    // échelonné de l'ouverture rejoué ici laissait la surface grandir vide pendant 100 à 150 ms.
    this.renderMenu(view);
    const after = node.getBoundingClientRect().height;
    if (!reducedMotion()) {
      if (after > before) node.animate([{ clipPath: `inset(${after - before}px 0px 0px 0px round ${MENU_RADIUS}px)` }, { clipPath: `inset(0px 0px 0px 0px round ${MENU_RADIUS}px)` }], { duration: 220, easing: EASE_OUT });
      node.querySelector(".list")?.animate([{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 160, easing: "ease-out" });
    }
    const first = node.querySelector<HTMLElement>('[aria-checked="true"]') ?? node.querySelector<HTMLElement>(".back, [role^=menuitem]");
    first?.focus({ preventScroll: true });
  }

  private dialogueWord(mode: DialogueMode): string {
    return mode === "on" ? this.texts.dialogueOn : mode === "strong" ? this.texts.dialogueStrong : this.texts.dialogueOff;
  }

  private renderMenu(view: ViewName): void {
    const p = this.controller;
    const node = this.$.menu;
    if (!p || !this.menu) return;
    const t = this.texts;
    const focusedLabel = (this.root.activeElement as HTMLElement | null)?.dataset?.key;
    const list = el("div", { class: "list" });
    const head = el("div", { class: "head", "aria-hidden": "true" });
    const setHead = (icon: string, title: string) => {
      head.innerHTML = icon;
      head.append(document.createTextNode(title));
      node.setAttribute("aria-label", title);
    };
    const radio = (key: string, label: string, checked: boolean, choose: () => void, aside?: string, disabled = false) => {
      const item = el("button", { class: "item", role: "menuitemradio", "aria-checked": String(checked), tabindex: "-1", "data-key": key });
      item.innerHTML = ICONS.check;
      const text = el("span", { class: "label" });
      text.textContent = label;
      item.appendChild(text);
      if (aside) {
        const side = el("span", { class: "aside" });
        side.textContent = aside;
        item.appendChild(side);
      }
      if (disabled) item.setAttribute("aria-disabled", "true");
      item.addEventListener("click", () => {
        if (disabled) return;
        choose();
      });
      list.appendChild(item);
    };
    const door = (key: string, label: string, icon: string, aside: string, to: ViewName) => {
      const item = el("button", { class: "item door", role: "menuitem", tabindex: "-1", "aria-haspopup": "menu", "data-key": key });
      const left = el("span", { class: "label" }, icon);
      left.append(document.createTextNode(label));
      item.appendChild(left);
      if (aside) {
        const side = el("span", { class: "aside" });
        side.textContent = aside;
        item.appendChild(side);
      }
      item.insertAdjacentHTML("beforeend", ICONS.chevronRight);
      item.addEventListener("click", () => this.goTo(to));
      list.appendChild(item);
    };
    const back = (to: ViewName) => {
      const item = el("button", { class: "back", tabindex: "-1", "data-key": "back" }, ICONS.arrowLeft);
      item.append(document.createTextNode(t.back));
      item.addEventListener("click", () => this.goTo(to));
      list.appendChild(item);
    };
    const sep = () => list.appendChild(el("div", { class: "sep", role: "separator" }));
    const note = (text: string) => {
      const n = el("div", { class: "note" });
      n.textContent = text;
      list.appendChild(n);
    };
    const close = () => this.closeMenu(true);

    if (view === "audio") {
      setHead(ICONS.audio, t.audio);
      for (const track of p.audioTracks) {
        radio(`a${track.number}`, track.label, track.number === p.currentAudioTrack, () => {
          close();
          void p.selectAudioTrack(track.number);
        }, track.playable ? undefined : t.notPlayableHere);
      }
      if (!this.hides("dialogue")) {
        sep();
        door("dialogue", t.dialogue, ICONS.speech, p.dialogueCapable ? this.dialogueWord(p.dialogue) : "", "dialogue");
      }
    } else if (view === "dialogue") {
      setHead(ICONS.speech, t.dialogue);
      back("audio");
      for (const mode of ["off", "on", "strong"] as const) {
        radio(`d${mode}`, this.dialogueWord(mode), p.dialogue === mode, () => {
          close();
          void p.setDialogue(mode);
        }, undefined, !p.dialogueCapable && mode !== "off");
      }
      note(p.dialogueCapable ? t.dialogueHint : t.dialogueUnavailable);
    } else if (view === "subtitles") {
      setHead(ICONS.captions, t.subtitles);
      for (const track of p.subtitleTracks) {
        radio(`s${track.id}`, track.label, track.id === p.currentSubtitle, () => {
          close();
          p.selectSubtitle(track.id);
        });
      }
      // « Aucun » après les pistes, comme Laterna : la liste commence par ce qu'on vient chercher.
      radio("snone", t.none, p.currentSubtitle === null, () => {
        close();
        p.selectSubtitle(null);
      });
      sep();
      const size = SUBTITLE_SIZES.indexOf(p.subtitleSize as (typeof SUBTITLE_SIZES)[number]);
      door("appearance", t.subtitleSize, ICONS.type, size >= 0 ? `${Math.round(p.subtitleSize * 100)} %` : "", "appearance");
      if (p.currentSubtitle !== null) {
        const row = el("div", { class: "stepper" });
        const name = el("span");
        name.textContent = t.subtitleOffset;
        const ctl = el("span", { class: "ctl" });
        const minus = el("button", { tabindex: "-1", "aria-label": t.earlier, "data-key": "earlier" });
        minus.textContent = "\u22120.5";
        const out = el("output");
        const sign = p.subtitleOffset > 0 ? "+" : p.subtitleOffset < 0 ? "\u2212" : "";
        out.textContent = t.subtitleOffsetValue.replace("{s}", `${sign}${Math.abs(p.subtitleOffset).toFixed(1).replace(/\.0$/, "")}`);
        const plus = el("button", { tabindex: "-1", "aria-label": t.later, "data-key": "later" });
        plus.textContent = "+0.5";
        minus.addEventListener("click", () => (p.subtitleOffset -= 0.5));
        plus.addEventListener("click", () => (p.subtitleOffset += 0.5));
        ctl.append(minus, out, plus);
        row.append(name, ctl);
        list.appendChild(row);
      }
    } else if (view === "appearance") {
      setHead(ICONS.type, t.subtitleSize);
      back("subtitles");
      for (const factor of SUBTITLE_SIZES) {
        radio(`z${factor}`, `${Math.round(factor * 100)} %`, Math.abs(p.subtitleSize - factor) < 0.01, () => (p.subtitleSize = factor), factor === 1 ? t.normal : undefined);
      }
    } else if (view === "settings") {
      setHead(ICONS.more, t.settings);
      door("speed", t.speed, ICONS.gauge, p.playbackRate === 1 ? t.normal : `${p.playbackRate}×`, "speed");
    } else if (view === "speed") {
      setHead(ICONS.gauge, t.speed);
      back("settings");
      for (const rate of PLAYBACK_RATES) {
        radio(`r${rate}`, rate === 1 ? t.normal : `${rate}×`, p.playbackRate === rate, () => {
          close();
          p.playbackRate = rate;
        });
      }
    }
    node.replaceChildren(head, list);
    if (focusedLabel) node.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusedLabel)}"]`)?.focus({ preventScroll: true });
  }
}

/** Enregistre `<lumen-player>` une fois ; un second import (deux copies du paquet) ne lève pas d'erreur. */
export function defineLumenPlayer(name = "lumen-player"): void {
  if (!customElements.get(name)) customElements.define(name, LumenPlayerElement);
}
