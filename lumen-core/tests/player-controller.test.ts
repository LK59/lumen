// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { PlaybackFailure } from "@lumen/index";

// Le contrôleur du lecteur prêt à poser (`src/player/controller.ts`) sur un moteur simulé : ce qu'il montre pendant qu'une
// lecture se rouvre, et ce qu'il en dit. Les symptômes d'origine, relevés sous WebKit (perte du décodeur, réouverture en
// pause) : 0:00 et une barre vide pendant plus d'une seconde, puis 0:00 resté affiché faute d'un dernier `timeupdate`.

interface Opened {
  options: { startSeconds: number; recover: (f: PlaybackFailure) => boolean };
}
const opened: Opened[] = [];
/** Ce que l'ouverture attend avant de lancer la lecture (`openingHold`) : la première image, d'ordinaire. */
let hold: Promise<void> | null = null;
/** Les pistes de sous-titres du fichier simulé. */
let subtitleTracks: { number: number; codecId: string; language: string | null; name: string | null; isForced: boolean }[] = [];

function fakePlayback(video: HTMLVideoElement) {
  return {
    get position() {
      return video.currentTime;
    },
    audioTracks: [],
    subtitleTracks,
    imageSubtitleTracks: [],
    currentAudioTrack: null,
    canCarryAudio: () => true,
    canShapeDialogue: () => false,
    presentationDelay: 0,
    lost: false,
    openingHold: () => hold,
    seek: async () => {},
    selectSubtitleTrack: () => {},
    subtitleAt: () => null,
    requestAudioTrack: async () => null,
  };
}

vi.mock("@lumen/index", () => ({
  openWithRelay: (options: Opened["options"] & { video: HTMLVideoElement }) => {
    opened.push({ options });
    return { playback: Promise.resolve(fakePlayback(options.video)), stop: () => {}, giveUp: () => {} };
  },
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

/** Une vidéo dont le test règle l'état : jsdom n'en lit aucune. */
function fakeVideo() {
  const video = document.createElement("video");
  const media = { readyState: 0, seeking: false, currentTime: 0, duration: NaN, paused: true };
  for (const key of Object.keys(media) as (keyof typeof media)[]) {
    Object.defineProperty(video, key, { configurable: true, get: () => media[key], set: (v) => ((media as Record<string, unknown>)[key] = v) });
  }
  video.play = async () => {};
  video.pause = () => {};
  document.body.append(video);
  return { video, media };
}

const failure = (atSeconds: number): PlaybackFailure =>
  ({ code: "decode-failed", message: "source perdue", atSeconds, canReopen: true, audio: null }) as unknown as PlaybackFailure;

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("le lecteur pendant une réouverture", () => {
  beforeEach(() => {
    opened.length = 0;
  });
  afterEach(() => {
    hold = null;
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("montre le point de reprise et la durée connue, pas 0 ni une barre vide, jusqu'à la première image", async () => {
    const { video, media } = fakeVideo();
    const player = new LumenPlayer({ video });
    await player.load({ src: "/film.mkv", startSeconds: 0 });
    Object.assign(media, { readyState: 4, currentTime: 31.5, duration: 52.9 });
    video.dispatchEvent(new Event("durationchange"));
    expect(player.position).toBe(31.5);

    const recovering: unknown[] = [];
    player.on("recovering", (detail) => recovering.push(detail));
    // La source se perd : le moteur demande s'il doit rouvrir, la nouvelle source part de zéro sans durée.
    expect(opened[0].options.recover(failure(31.5))).toBe(true);
    Object.assign(media, { readyState: 0, currentTime: 0, duration: NaN });
    await settle();
    expect(opened).toHaveLength(2);
    expect(opened[1].options.startSeconds).toBe(31.5);
    expect(recovering).toHaveLength(1);
    expect(player.position).toBe(31.5);
    expect(player.duration).toBe(52.9);

    // Métadonnées lues, image pas encore là : toujours le point de reprise.
    Object.assign(media, { readyState: 1, duration: 52.95 });
    expect(player.position).toBe(31.5);
    // La première image au point de départ : la vidéo reprend la main.
    Object.assign(media, { readyState: 2, currentTime: 31.48 });
    expect(player.position).toBe(31.48);
    expect(player.duration).toBe(52.95);
    player.destroy();
  });

  it("émet la dernière position d'une rafale de timeupdate, même si la vidéo se tait ensuite", async () => {
    vi.useFakeTimers();
    const { video, media } = fakeVideo();
    const player = new LumenPlayer({ video });
    await player.load({ src: "/film.mkv", startSeconds: 0 });
    Object.assign(media, { readyState: 4, duration: 52.9 });
    const seen: number[] = [];
    player.on("timeupdate", ({ position }) => seen.push(position));
    vi.advanceTimersByTime(1000);
    media.currentTime = 1;
    video.dispatchEvent(new Event("timeupdate"));
    media.currentTime = 9.7;
    video.dispatchEvent(new Event("timeupdate"));
    expect(seen.at(-1)).toBe(1);
    vi.advanceTimersByTime(250);
    expect(seen.at(-1)).toBe(9.7);
    player.destroy();
  });

  it("une pause demandée pendant l'ouverture tient : la lecture ne repart pas quand l'ouverture se termine", async () => {
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const { video } = fakeVideo();
    const play = vi.fn(async () => {});
    video.play = play;
    const player = new LumenPlayer({ video });
    const loading = player.load({ src: "/film.mkv", startSeconds: 0 });
    await settle();
    player.pause();
    release();
    await loading;
    await settle();
    expect(play).not.toHaveBeenCalled();
    player.destroy();
  });
});

describe("la pleine fenêtre, là où le plein écran d'élément n'existe pas (iPhone)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("style");
    document.body.removeAttribute("style");
  });

  /** Un cadre sans `requestFullscreen` : ce que voit un lecteur sur iPhone. */
  function iphoneFrame(withPopover: boolean) {
    const { video } = fakeVideo();
    (video as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen = vi.fn();
    const frame = document.createElement("div");
    frame.setAttribute("style", "width: 320px; transform: translateZ(0)");
    Object.defineProperty(frame, "requestFullscreen", { value: undefined });
    let open = false;
    if (withPopover) {
      Object.assign(frame, { showPopover: vi.fn(() => (open = true)), hidePopover: vi.fn(() => (open = false)) });
      const matches = frame.matches.bind(frame);
      Object.defineProperty(frame, "matches", { value: (sel: string) => (sel === ":popover-open" ? open : matches(sel)) });
    }
    frame.append(video);
    document.body.append(frame);
    return { video, frame };
  }

  it("remplit la fenêtre par la couche supérieure, bloque le défilement, et rend tout tel quel au retour", async () => {
    const { video, frame } = iphoneFrame(true);
    document.documentElement.style.overflow = "scroll";
    const player = new LumenPlayer({ video, frame });
    const seen: boolean[] = [];
    player.on("fullscreenchange", ({ fullscreen }) => seen.push(fullscreen));
    expect(player.fullscreenMode).toBe("window");
    await player.toggleFullscreen();
    expect(player.fullscreen).toBe(true);
    expect((frame as unknown as { showPopover: () => void }).showPopover).toHaveBeenCalled();
    expect(frame.getAttribute("popover")).toBe("manual");
    expect(frame.style.position).toBe("fixed");
    expect(frame.style.getPropertyPriority("position")).toBe("important");
    expect(document.documentElement.style.overflow).toBe("hidden");
    expect(document.body.style.overflow).toBe("hidden");
    expect((video as HTMLVideoElement & { webkitEnterFullscreen: () => void }).webkitEnterFullscreen).not.toHaveBeenCalled();
    // Le même bouton ramène.
    await player.toggleFullscreen();
    expect(player.fullscreen).toBe(false);
    expect(frame.hasAttribute("popover")).toBe(false);
    // Les propriétés de l'hôte, une par une : le navigateur réécrit l'attribut à sa façon (`translateZ(0px);`).
    expect([frame.style.width, frame.style.transform, frame.style.position, frame.style.zIndex]).toEqual(["320px", "translateZ(0px)", "", ""]);
    expect(document.documentElement.style.overflow).toBe("scroll");
    expect(document.body.style.overflow).toBe("");
    expect(seen).toEqual([true, false]);
    player.destroy();
  });

  it("ne rend que ce qu'elle a posé : une variable écrite pendant la pleine fenêtre reste à sa valeur du moment", async () => {
    const { video, frame } = iphoneFrame(true);
    frame.style.setProperty("--_lift", "10px");
    const player = new LumenPlayer({ video, frame });
    await player.toggleFullscreen();
    frame.style.setProperty("--_lift", "90px");
    await player.toggleFullscreen();
    expect(frame.style.getPropertyValue("--_lift")).toBe("90px");
    player.destroy();
  });

  it("Échap fait sortir, sauf s'il a déjà servi (un menu qui se ferme) ; détruire le lecteur rend la page", async () => {
    const { video, frame } = iphoneFrame(false);
    const player = new LumenPlayer({ video, frame });
    await player.toggleFullscreen();
    expect(frame.style.position).toBe("fixed");
    const taken = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
    taken.preventDefault();
    document.dispatchEvent(taken);
    expect(player.fullscreen).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(player.fullscreen).toBe(false);
    await player.toggleFullscreen();
    player.destroy();
    expect(document.documentElement.style.overflow).toBe("");
    expect(frame.style.position).toBe("");
  });

  it("le plein écran du système d'Apple seulement sur demande", async () => {
    const { video, frame } = iphoneFrame(false);
    const player = new LumenPlayer({ video, frame, nativeVideoFullscreen: true });
    expect(player.fullscreenMode).toBe("video");
    await player.toggleFullscreen();
    expect((video as HTMLVideoElement & { webkitEnterFullscreen: () => void }).webkitEnterFullscreen).toHaveBeenCalled();
    player.destroy();
  });
});


describe("les sous-titres stylés", () => {
  afterEach(() => {
    subtitleTracks = [];
    document.body.innerHTML = "";
  });

  it("posent leur couche juste après la vidéo, dans son parent, et non dans le cadre", async () => {
    // Le cadre de <lumen-player> est l'hôte, la vidéo vit dans son ombre : une couche ajoutée à l'hôte n'était jamais affichée.
    subtitleTracks = [{ number: 3, codecId: "S_TEXT/ASS", language: "fr", name: null, isForced: false }];
    const { video } = fakeVideo();
    const stage = document.createElement("div");
    const frame = document.createElement("div");
    stage.append(video);
    frame.append(stage);
    document.body.append(frame);
    const layer = document.createElement("div");
    const factory = vi.fn(async () => ({ element: layer, select: async () => {}, setOffset: () => {}, destroy: () => {} }));
    const player = new LumenPlayer({ video, frame, styledSubtitles: factory });
    await player.load({ src: "/film.mkv" });
    await settle();
    expect(factory).toHaveBeenCalledOnce();
    expect(layer.parentElement).toBe(stage);
    expect(layer.previousElementSibling).toBe(video);
    player.destroy();
  });
});
