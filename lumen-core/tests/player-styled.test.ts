// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import type * as Player from "@lumen/player/controller";
import type * as Ass from "@lumen/subtitles-ass";

// La prise `styledSubtitles` du lecteur (`src/player/controller.ts`) et l'entrée `@lk59/lumen-core/ass` : deux déclarations
// du même contrat, l'une sans dépendre de l'autre (le lecteur ne doit rien tirer de libass). Les symptômes d'origine, vus
// dans `<lumen-player>` : le calque ajouté à l'élément hôte, hors de son shadow DOM, ne s'affichait pas ; et en plein écran
// du système de l'iPhone, qui ne montre que la vidéo, une piste ASS n'avait plus de texte du tout.

// Les deux sens : un changement d'un seul côté casse `tsc --noEmit`.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const factories: Same<Player.StyledSubtitleFactory, Ass.StyledSubtitleFactory> = true;
const renderers: Same<Player.StyledSubtitleRenderer, Ass.StyledSubtitleRenderer> = true;
const entry: Player.StyledSubtitleFactory = null as unknown as typeof Ass.createStyledSubtitles;
void [factories, renderers, entry];

const ASS = 4;
const SRT = 5;

function fakePlayback(video: HTMLVideoElement) {
  return {
    get position() {
      return video.currentTime;
    },
    audioTracks: [],
    subtitleTracks: [
      { number: ASS, codecId: "S_TEXT/ASS", language: "fr", isForced: false, name: "ASS" },
      { number: SRT, codecId: "S_TEXT/UTF8", language: "fr", isForced: false, name: "SRT" },
    ],
    imageSubtitleTracks: [],
    currentAudioTrack: null,
    canCarryAudio: () => true,
    canShapeDialogue: () => false,
    presentationDelay: 0,
    lost: false,
    openingHold: () => null,
    seek: async () => {},
    selectSubtitleTrack: () => {},
    subtitleAt: () => "Texte de la réplique",
    requestAudioTrack: async () => null,
  };
}

vi.mock("@lumen/index", () => ({
  openWithRelay: (options: { video: HTMLVideoElement }) => ({ playback: Promise.resolve(fakePlayback(options.video)), stop: () => {}, giveUp: () => {} }),
  ImageSubtitles: class {
    select() {}
    destroy() {}
    size = 1;
    delay = 0;
    margins = {};
  },
  ExternalSubtitleTrack: { load: async () => null },
}));

const { LumenPlayer } = await import("@lumen/player/controller");

const settle = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  // Le cadre d'un `<lumen-player>` : un hôte dont la vidéo vit dans le shadow DOM.
  const frame = document.createElement("div");
  const stage = frame.attachShadow({ mode: "open" }).appendChild(document.createElement("div"));
  const video = stage.appendChild(document.createElement("video"));
  video.play = async () => {};
  document.body.append(frame);
  const selected: (number | null)[] = [];
  const renderer = { element: document.createElement("div"), select: async (track: number | null) => void selected.push(track), setOffset: () => {}, destroy: vi.fn() };
  const factory = vi.fn(async () => renderer);
  const player = new LumenPlayer({ video, frame, styledSubtitles: factory });
  const lines: (string | null)[] = [];
  player.on("cue", ({ line }) => lines.push(line?.text ?? null));
  return { frame, video, renderer, factory, selected, player, lines };
}

describe("la prise styledSubtitles", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("pose le calque à côté de la vidéo (dans le shadow DOM), pas dans l'hôte, et le retire à la destruction", async () => {
    const { frame, video, renderer, factory, player } = setup();
    await player.load({ src: "/film.mkv" });
    await settle();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(video.nextElementSibling).toBe(renderer.element);
    expect(frame.children).toHaveLength(0);
    player.destroy();
    expect(renderer.destroy).toHaveBeenCalled();
    expect(renderer.element.isConnected).toBe(false);
  });

  it("piste ASS : dessinée, sans texte simple ; SubRip : calque éteint et texte simple", async () => {
    const { selected, player, lines } = setup();
    await player.load({ src: "/film.mkv" });
    await settle();
    player.selectSubtitle(ASS);
    await settle();
    expect(selected.at(-1)).toBe(ASS);
    expect(lines.at(-1) ?? null).toBeNull();
    player.selectSubtitle(SRT);
    await settle();
    expect(selected.at(-1)).toBeNull();
    expect(lines.at(-1)).toBe("Texte de la réplique");
    player.destroy();
  });

  it("plein écran du système (iPhone) : la piste ASS en texte simple le temps du plein écran", async () => {
    const { video, player, lines } = setup();
    await player.load({ src: "/film.mkv" });
    await settle();
    player.selectSubtitle(ASS);
    await settle();
    expect(lines.at(-1) ?? null).toBeNull();
    Object.defineProperty(video, "webkitDisplayingFullscreen", { configurable: true, value: true });
    video.dispatchEvent(new Event("webkitbeginfullscreen"));
    expect(lines.at(-1)).toBe("Texte de la réplique");
    Object.defineProperty(video, "webkitDisplayingFullscreen", { configurable: true, value: false });
    video.dispatchEvent(new Event("webkitendfullscreen"));
    expect(lines.at(-1)).toBeNull();
    player.destroy();
  });
});
