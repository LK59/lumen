// @vitest-environment jsdom
// Refaire la source du <video> pour changer le codec du son là où un tampon ne le peut pas (WebKit).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpByteSource, ReadAbandoned } from "@lumen/engine/byteSource";
import type { LightSession } from "@lumen/engine/lightSession";
import type { MatroskaFile, MatroskaTrack } from "@lumen/engine/matroska";
import type { ChosenPath } from "@lumen/engine/pathSelector";
import type { Remuxer, RemuxPlan } from "@lumen/engine/remuxer";
import * as paths from "../src/engine/pathSelector";
import { RemuxPlayback } from "@lumen/engine/remuxPlayback";

const EAC3 = 'audio/mp4; codecs="ec-3"';
const AC3 = 'audio/mp4; codecs="ac-3"';
const AAC = 'audio/mp4; codecs="mp4a.40.2"';
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/604.1";
const DELAY = 0.08;

/** Un segment du banc : une étiquette et la plage qu'il couvre (horloge du lecteur). Un en-tête n'en a pas. */
const media = (label: number, start: number, end: number) => new Uint8Array(new Float64Array([label, start, end]).buffer);
const read = (bytes: Uint8Array) => (bytes.byteLength === 24 ? new Float64Array(bytes.slice().buffer) : null);

class Buffer extends EventTarget {
  updating = false;
  mode = "";
  ranges: [number, number][] = [];
  labels: number[] = [];
  constructor(
    readonly source: Source,
    readonly type: string
  ) {
    super();
  }
  get buffered() {
    if (!this.source.sourceBuffers.includes(this)) throw new DOMException("retiré", "InvalidStateError");
    return spans(this.ranges);
  }
  private run(change: () => void) {
    if (this.updating || !this.source.sourceBuffers.includes(this)) throw new DOMException("occupé", "InvalidStateError");
    this.updating = true;
    queueMicrotask(() => {
      change();
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }
  appendBuffer(bytes: Uint8Array) {
    this.run(() => {
      const chunk = read(bytes);
      if (!chunk) return;
      this.labels.push(chunk[0]);
      const all = [...this.ranges, [chunk[1], chunk[2]] as [number, number]].sort((a, b) => a[0] - b[0]);
      this.ranges = all.reduce<[number, number][]>((out, [s, e]) => {
        const last = out.at(-1);
        if (last && s <= last[1] + 0.05) last[1] = Math.max(last[1], e);
        else out.push([s, e]);
        return out;
      }, []);
    });
  }
  remove(from: number, to: number) {
    this.run(() => {
      this.ranges = this.ranges.flatMap(([s, e]) => [[s, Math.min(e, from)], [Math.max(s, to), e]].filter(([a, b]) => b > a) as [number, number][]);
    });
  }
  abort() {}
}

class Source extends EventTarget {
  static all: Source[] = [];
  /** Une source que l'élément n'ouvre jamais, ou qui refuse ses tampons. */
  static mute = false;
  static refuse: string | null = null;
  static isTypeSupported = () => true;
  readyState = "closed";
  duration = NaN;
  streaming = true;
  sourceBuffers: Buffer[] = [];
  constructor() {
    super();
    Source.all.push(this);
  }
  addSourceBuffer(type: string) {
    if (type === Source.refuse) throw new DOMException("refusé", "NotSupportedError");
    const buffer = new Buffer(this, type);
    this.sourceBuffers.push(buffer);
    return buffer;
  }
  endOfStream() {
    this.readyState = "ended";
  }
  attached() {
    if (Source.mute) return;
    setTimeout(() => {
      this.readyState = "open";
      this.dispatchEvent(new Event("sourceopen"));
    }, 5);
  }
  detached() {
    this.readyState = "closed";
    this.sourceBuffers = [];
    this.dispatchEvent(new Event("sourceclose"));
  }
}

const spans = (ranges: [number, number][]) => ({ length: ranges.length, start: (i: number) => ranges[i][0], end: (i: number) => ranges[i][1] }) as unknown as TimeRanges;

/** Un élément qui charge comme la norme le dit : poser une source le vide, le met en pause sans le dire, et rend sa vitesse. */
class Video extends EventTarget {
  loads = 0;
  source: Source | null = null;
  paused = true;
  seeking = false;
  volume = 0.4;
  muted = false;
  defaultPlaybackRate = 1;
  playbackRate = 1;
  disableRemotePlayback = false;
  readyState = 0;
  networkState = 0;
  error = null;
  ended = false;
  private time = 0;
  plays = 0;
  private later(...types: string[]) {
    for (const type of types) setTimeout(() => this.dispatchEvent(new Event(type)), 0);
  }
  get srcObject() {
    return this.source;
  }
  set srcObject(next: Source | null) {
    this.loads += 1;
    const had = this.source;
    this.source = next;
    had?.detached();
    if (had) this.later("abort", "emptied", ...(this.time > 0 ? ["timeupdate"] : []), "durationchange");
    this.paused = true;
    this.playbackRate = this.defaultPlaybackRate;
    this.time = 0;
    this.seeking = false;
    next?.attached();
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(at: number) {
    this.time = at;
    // Vide, l'élément retient la position et n'en dit rien.
    if (!this.source?.sourceBuffers.length) return;
    this.seeking = true;
    this.later("seeking");
    setTimeout(() => {
      this.seeking = false;
      this.dispatchEvent(new Event("seeked"));
    }, 0);
  }
  /** La lecture avance, sans saut. */
  advance(to: number) {
    this.time = to;
    this.dispatchEvent(new Event("timeupdate"));
  }
  get buffered() {
    const lanes = this.source?.sourceBuffers.map((b) => b.ranges) ?? [];
    if (lanes.length === 0) return spans([]);
    return spans(
      lanes.reduce((all, lane) => all.flatMap(([s, e]) => lane.map(([a, b]) => [Math.max(s, a), Math.min(e, b)] as [number, number]).filter(([a, b]) => b > a)))
    );
  }
  play() {
    this.plays += 1;
    if (this.paused) {
      this.paused = false;
      this.later("play", "waiting");
    }
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.later("pause");
  }
  removeAttribute() {}
}

const VIDEO = { number: 1, type: "video", codecId: "V_MPEG4/ISO/AVC", isEnabled: true } as MatroskaTrack;
const SOUND = { number: 2, type: "audio", codecId: "A_EAC3", isEnabled: true, audio: { channels: 6, sampleRate: 48000 } } as MatroskaTrack;
const OTHER = { number: 3, type: "audio", codecId: "A_AC3", isEnabled: true, audio: { channels: 6, sampleRate: 48000 } } as MatroskaTrack;
const PLAN: RemuxPlan = { videoMimeType: 'video/mp4; codecs="avc1.640028"', audioMimeType: EAC3, videoInit: new Uint8Array(1), audioInit: new Uint8Array(1), durationSeconds: 600 };

/** L'original : une image clé toutes les 5 s, deux morceaux par groupe, qui en disent le même début. Étiquette : 1000 + l'instant. */
function original() {
  let [at, start] = [0, 0];
  const seeks: number[] = [];
  let refuse: ((e: Error) => void) | null = null;
  return {
    seeks,
    /** Le lien ne livre plus rien : un morceau demandé attend qu'on le coupe. `asked` : les morceaux demandés. */
    stuck: false,
    asked: 0,
    seekable: true,
    seekTo: (s: number) => {
      seeks.push(s);
      at = Math.floor(s / 5) * 5;
    },
    async nextSegment() {
      this.asked += 1;
      if (this.stuck) {
        // Coupé en plein morceau, le lecteur du fichier ne sait plus où il en est.
        at += 7.5;
        await new Promise((_, reject) => (refuse = reject));
      }
      if (at >= 600) return null;
      const from = at;
      start = Math.floor(at / 5) * 5;
      at += 2.5;
      const chunk = media(1000 + from, from + DELAY, at + DELAY);
      return { video: [chunk], audio: chunk, subtitles: [], endSeconds: at };
    },
    diagnostics: () => ({ segmentStartSeconds: start, presentationDelaySeconds: DELAY, transcodedAudio: false }),
    keyframeAfter: (s: number) => (Math.floor(s / 5) + 1) * 5,
    keyframeAtOrBefore: (s: number) => Math.floor(s / 5) * 5,
    abandonReads: () => refuse?.(new ReadAbandoned()),
    stopAhead: false,
    stoppedShort: false,
    copiedSoundMissing: false,
    openingSettled: () => {},
    seekSettled: () => {},
    settleDelay: () => {},
    networkSinceSeek: () => null,
    close: vi.fn(),
  };
}

/** Une version allégée, trois secondes par segment. Étiquette : `base` + le rang. */
function light(base: number, sound = AAC) {
  let gate = Promise.resolve();
  const asked: number[] = [];
  const session = {
    segments: Array.from({ length: 200 }, (_, i) => ({ index: i, url: "", at: i * 3, duration: 3 })),
    video: { mime: 'video/mp4; codecs="avc1.64001e"' },
    audio: { mime: sound },
    init: () => new Uint8Array(1),
    bytes: async (i: number) => {
      asked.push(i);
      await gate;
      return new Uint8Array(1);
    },
    warm: () => {},
    abandon: () => {},
    silentMs: 0,
    chunk: async (i: number) => ({ bytes: media(base + i, i * 3 + DELAY, i * 3 + 3 + DELAY), start: i * 3 + DELAY, end: i * 3 + 3 + DELAY }),
  };
  return { session: session as unknown as LightSession, asked, hold: (until: Promise<void>) => void (gate = until) };
}

const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await pause(10);
  }
  throw new Error(`toujours faux : ${what}`);
}

let open: RemuxPlayback[] = [];
async function playing(at = 100) {
  const video = new Video();
  const remuxer = original();
  const source = Object.assign(Object.create(HttpByteSource.prototype) as HttpByteSource, { close: vi.fn(), holdReadahead: vi.fn(), dropReadahead: vi.fn(), networkSilentMs: () => 0, keep: undefined });
  const file = { durationSeconds: 600, tracks: [VIDEO, SOUND, OTHER], cues: [{ timeUs: 0, track: 1, clusterOffset: 0 }] } as unknown as MatroskaFile;
  const onError = vi.fn();
  const playback = await RemuxPlayback.start(
    video as unknown as HTMLVideoElement,
    source,
    file,
    VIDEO,
    SOUND,
    { path: "remux", remuxer: remuxer as unknown as Remuxer, plan: PLAN, attempts: [] } as unknown as ChosenPath,
    { streamUrl: "http://x/f.mkv", startSeconds: at, onError, fluid: true }
  );
  open.push(playback);
  void video.play();
  await until(() => video.currentTime >= at && !video.seeking && (playback.fluid?.leadS ?? 0) > 10, "le film joue");
  await pause(20);
  return { video, playback, fluid: playback.fluid!, remuxer, onError };
}
const now = () => Source.all.at(-1)!;
const labels = () => now().sourceBuffers.map((b) => b.labels[0]);

beforeEach(() => {
  Source.all = [];
  Source.mute = false;
  Source.refuse = null;
  open = [];
  vi.stubGlobal("ManagedMediaSource", Source);
  vi.stubGlobal("navigator", { userAgent: SAFARI });
});
afterEach(async () => {
  for (const playback of open) playback.destroy();
  await pause(5);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("suspendre l'original, le temps qu'une version allégée arrive", () => {
  /** Le film a joué presque toute son avance, et le morceau suivant n'arrive pas. */
  const starving = async () => {
    const bench = await playing();
    bench.remuxer.stuck = true;
    const { asked } = bench.remuxer;
    for (let at = 102; bench.fluid.leadS > 2; at += 1) {
      bench.video.advance(at);
      await pause(1);
    }
    await until(() => bench.remuxer.asked > asked, "un morceau demandé");
    return bench;
  };

  it("coupe le morceau en route et n'en demande plus ; la reprise suit la dernière image, sans trou ni reste", async () => {
    const { video, fluid, remuxer, onError } = await starving();
    const [{ currentTime, loads }, sent] = [video, [...now().sourceBuffers[0].labels]];
    expect(fluid.suspendOriginal(true)).toBe(true);
    remuxer.stuck = false;
    const { asked } = remuxer;
    await pause(80);
    video.advance(currentTime + 0.2);
    await pause(20);
    expect(remuxer.asked).toBe(asked);
    expect(fluid.awaitedMs).toBeGreaterThan(50);
    expect(fluid.suspendOriginal(false)).toBe(false);
    await until(() => fluid.leadS > 10, "l'avance se refait");
    expect(now().sourceBuffers[0].ranges).toHaveLength(1);
    // Au pire le groupe d'images de la coupure est relu ; jamais sauté.
    const after = now().sourceBuffers[0].labels.slice(sent.length);
    expect(after[0]).toBeLessThanOrEqual(sent.at(-1)! + 2.5);
    expect(video.currentTime).toBeCloseTo(currentTime + 0.2);
    expect(video.loads).toBe(loads);
    expect(onError).not.toHaveBeenCalled();
  });

  it("un saut pendant la suspension est servi à la reprise, à la seconde exacte", async () => {
    const { video, fluid, remuxer, onError } = await starving();
    fluid.suspendOriginal(true);
    remuxer.stuck = false;
    video.currentTime = 312.4;
    await pause(40);
    fluid.suspendOriginal(false);
    await until(() => fluid.leadS > 10, "l'avance se refait");
    expect(video.currentTime).toBe(312.4);
    expect(now().sourceBuffers[0].labels.at(-1)).toBeGreaterThan(1312);
    expect(onError).not.toHaveBeenCalled();
  });

  it("la version allégée qui prend la place lève la suspension, et rien ne se suspend pendant qu'elle joue", async () => {
    const { fluid, onError } = await starving();
    expect(fluid.suspendOriginal(true)).toBe(true);
    const { session } = light(2000, EAC3);
    expect(await fluid.toLight(session, true)).toBe(true);
    await until(() => fluid.leadS > 10, "l'avance se refait");
    expect(fluid.onScreen).toBe(session);
    expect(fluid.suspendOriginal(true)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("needsRebuild", () => {
  it("dit vrai sur WebKit quand la famille du son change, dans les deux sens, et jamais ailleurs", async () => {
    const { fluid } = await playing();
    const [aac, same] = [light(2000).session, light(3000, EAC3).session];
    expect(fluid.needsRebuild(aac)).toBe(true);
    expect(fluid.needsRebuild(same)).toBe(false);
    expect(fluid.needsRebuild(null)).toBe(false);
    expect(await fluid.rebuild(aac)).toBe(true);
    await until(() => fluid.joins === 1, "posée");
    expect(fluid.needsRebuild(null)).toBe(true);
    expect(fluid.needsRebuild(same)).toBe(true);
    // Un autre profil d'AAC n'est pas un autre codec.
    expect(fluid.needsRebuild(light(4000, 'audio/mp4; codecs="mp4a.40.5"').session)).toBe(false);
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0 Safari/537.36" });
    expect(fluid.needsRebuild(null)).toBe(false);
  });
});

describe("reconstruire sur une version allégée", () => {
  it("rouvre à la position exacte, avec le son de la version, en un seul chargement", async () => {
    const { video, fluid, onError } = await playing();
    const { session } = light(2000);
    expect(fluid.sound).toEqual({ mime: EAC3, copied: true });
    video.advance(103.456);
    const loads = video.loads;
    expect(await fluid.rebuild(session)).toBe(true);
    await until(() => fluid.joins === 1, "posée");
    expect(video.currentTime).toBe(103.456);
    expect(video.loads).toBe(loads + 1);
    expect(now().sourceBuffers.map((b) => b.type)).toEqual([session.video.mime, AAC]);
    expect(labels()).toEqual([2034, 2034]);
    expect(now().duration).toBeCloseTo(600 + DELAY);
    expect(Source.all[0].readyState).toBe("closed");
    expect(fluid.sound).toEqual({ mime: AAC, copied: false });
    expect(fluid.onScreen).toBe(session);
    expect(fluid.gone).toBe(false);
    expect(fluid.lastJoin?.joinAt).toBeCloseTo(103.456);
    await until(() => fluid.leadS > 10, "l'avance se refait");
    expect(onError).not.toHaveBeenCalled();
  });

  it("garde lecture, vitesse et volume ; un film en pause le reste", async () => {
    const { video, fluid } = await playing();
    video.playbackRate = 1.5;
    video.volume = 0.3;
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.joins === 1, "posée");
    expect([video.paused, video.playbackRate, video.defaultPlaybackRate, video.volume]).toEqual([false, 1.5, 1, 0.3]);

    video.pause();
    await pause(20);
    const { plays, currentTime } = video;
    expect(await fluid.rebuild(null)).toBe(true);
    await until(() => fluid.joins === 2, "revenue");
    await pause(30);
    expect([video.paused, video.plays, video.currentTime]).toEqual([true, plays, currentTime]);
  });

  it("l'élément garde sa source tant que le premier segment n'est pas là, et la position est relue à son arrivée", async () => {
    const { video, fluid } = await playing();
    const { session, hold, asked } = light(2000);
    let arrive = () => {};
    hold(new Promise<void>((resolve) => (arrive = resolve)));
    const rebuilt = fluid.rebuild(session);
    await pause(20);
    expect(asked).toEqual([33]);
    expect(Source.all).toHaveLength(1);
    video.advance(104.5);
    // Une seule à la fois.
    expect(await fluid.rebuild(light(3000).session)).toBe(false);
    arrive();
    expect(await rebuilt).toBe(true);
    await until(() => fluid.joins === 1, "posée");
    // La tête a changé de segment, à une demi-seconde de la fin du suivant : celui d'après est chargé aussi.
    expect([...new Set(asked)]).toEqual([33, 34, 35]);
    expect(video.currentTime).toBe(104.5);
    expect(labels()).toEqual([2034, 2034]);
  });

  it("l'hôte ne voit ni l'élément vidé, ni l'horloge à zéro, ni panne", async () => {
    const { video, fluid, onError } = await playing();
    const seen: string[] = [];
    for (const type of ["abort", "emptied", "timeupdate", "durationchange", "waiting", "pause", "error", "ended"])
      video.addEventListener(type, () => void seen.push(`${type} ${video.currentTime}`));
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.joins === 1, "posée");
    await pause(30);
    expect(seen).toEqual([]);
    // Le rideau est levé : la suite s'entend.
    video.advance(101);
    video.advance(102);
    expect(seen).toEqual(["timeupdate 101", "timeupdate 102"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("pendant la réouverture, rien ne passe pour perdu ni pour revenu à zéro", async () => {
    const { video, playback, fluid } = await playing();
    video.advance(101);
    Source.mute = true;
    expect(await fluid.rebuild(light(2000).session)).toBe(true);
    expect([fluid.gone, playback.lost, playback.position, playback.presentationDelay]).toEqual([false, false, 101, DELAY]);
    expect(await fluid.rebuild(null)).toBe(false);
  });

  it("ensuite, un palier plus léger se raccorde sans reconstruire", async () => {
    const { fluid } = await playing();
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.leadS > 10, "l'avance se refait");
    const sources = Source.all.length;
    const lower = light(3000).session;
    expect(fluid.needsRebuild(lower)).toBe(false);
    expect(fluid.joinIndex(lower)).not.toBeNull();
    expect(await fluid.toLight(lower, true)).toBe(true);
    await until(() => now().sourceBuffers[1].labels.some((l) => l >= 3000), "le palier suivant");
    expect(Source.all).toHaveLength(sources);
    expect(fluid.onScreen).toBe(lower);
  });
});

describe("reconstruire sur l'original", () => {
  it("attend la tête à l'image clé préparée, et rejoue ce que `stage` a lu", async () => {
    const { video, fluid, remuxer } = await playing();
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.leadS > 12, "l'avance se refait");
    expect(await fluid.stage((seconds) => seconds >= 8)).toBe(true);
    const { length } = remuxer.seeks;
    const back = fluid.rebuild(null);
    await pause(80);
    expect(Source.all).toHaveLength(2);
    // La tête passe la première image clé préparée (110 s, horloge du fichier).
    const staged = remuxer.seeks.at(-1)!;
    video.advance(staged + DELAY + 3);
    expect(await back).toBe(true);
    await until(() => fluid.joins === 2, "revenue");
    expect(remuxer.seeks).toHaveLength(length);
    expect(labels()).toEqual([1000 + staged, 1000 + staged]);
    expect(now().sourceBuffers[1].type).toBe(EAC3);
    expect(video.currentTime).toBeCloseTo(staged + DELAY + 3);
    expect([fluid.onScreen, fluid.sound]).toEqual([null, { mime: EAC3, copied: true }]);
    await until(() => fluid.leadS > 12, "la suite vient du fichier");
    expect(now().sourceBuffers[0].labels.slice(0, 3)).toEqual([0, 2.5, 5].map((s) => 1000 + staged + s));
  });

  it("sans préparation, lit le groupe d'images de la tête avant de toucher à l'élément", async () => {
    const { video, fluid, remuxer } = await playing();
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.leadS > 10, "l'avance se refait");
    video.advance(107);
    expect(await fluid.rebuild(null)).toBe(true);
    await until(() => fluid.joins === 2, "revenue");
    expect(remuxer.seeks.at(-1)).toBe(105);
    expect(labels()).toEqual([1105, 1105]);
    expect(video.currentTime).toBe(107);
  });

  it("une préparation effacée pendant l'attente : rien ne change", async () => {
    const { fluid } = await playing();
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.leadS > 12, "l'avance se refait");
    await fluid.stage((seconds) => seconds >= 8);
    const back = fluid.rebuild(null);
    fluid.cancelStage();
    expect(await back).toBe(false);
    expect(Source.all).toHaveLength(2);
    expect(fluid.onScreen).not.toBeNull();
  });
});

describe("changer de piste pendant une version allégée", () => {
  /** L'original rouvert sur l'autre piste : un second remultiplexeur, dont le son se nomme autrement. */
  const reopened = () => {
    const next = Object.assign(original(), { sameDelayAs: vi.fn() });
    const opening = vi.spyOn(paths, "choosePlaybackPath").mockImplementation(async () => ({ path: "remux", remuxer: next, plan: { ...PLAN, audioMimeType: AC3 } }) as unknown as ChosenPath);
    return { next, opening };
  };
  const onLight = async () => {
    const bench = await playing();
    await bench.fluid.rebuild(light(2000).session);
    await until(() => bench.fluid.leadS > 12, "l'avance se refait");
    return bench;
  };

  it("la version qui porte l'autre piste prend la place à la seconde exacte, et rien de l'original n'est lu", async () => {
    const { opening } = reopened();
    const { video, playback, fluid, remuxer, onError } = await onLight();
    video.advance(103.4);
    const { asked } = remuxer;
    expect(await fluid.rebuild(light(5000).session, { track: OTHER.number })).toBe(true);
    await until(() => fluid.joins === 2, "posée");
    expect(video.currentTime).toBe(103.4);
    expect(labels()).toEqual([5034, 5034]);
    expect([playback.currentAudioTrack, fluid.track]).toEqual([OTHER.number, OTHER.number]);
    expect([opening.mock.calls.length, remuxer.asked - asked]).toEqual([0, 0]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("l'original revient avec cette piste, sur le décalage déjà dans le tampon, et l'ancien est fermé", async () => {
    const { next, opening } = reopened();
    const { video, fluid, remuxer } = await onLight();
    await fluid.rebuild(light(5000).session, { track: OTHER.number });
    await until(() => fluid.leadS > 12, "l'avance se refait");
    expect(fluid.needsRebuild(null)).toBe(true);
    expect(await fluid.stage((seconds) => seconds >= 8)).toBe(true);
    expect(opening).toHaveBeenCalledTimes(1);
    expect(opening.mock.calls[0][0].audioTrack).toBe(OTHER);
    expect(next.sameDelayAs).toHaveBeenCalledWith(remuxer);
    expect(remuxer.close).toHaveBeenCalledTimes(1);
    const staged = next.seeks.at(-1)!;
    const back = fluid.rebuild(null);
    video.advance(staged + DELAY + 1);
    expect(await back).toBe(true);
    await until(() => fluid.joins === 3, "revenue");
    expect(now().sourceBuffers[1].type).toBe(AC3);
    expect(labels()).toEqual([1000 + staged, 1000 + staged]);
    expect(fluid.sound).toEqual({ mime: AC3, copied: true });
  });

  it("revenue à la première piste avant tout essai : l'original n'a rien à rouvrir", async () => {
    const { opening } = reopened();
    const { fluid } = await onLight();
    await fluid.rebuild(light(5000).session, { track: OTHER.number });
    await until(() => fluid.leadS > 12, "l'avance se refait");
    await fluid.rebuild(light(6000).session, { track: SOUND.number });
    await until(() => fluid.leadS > 12, "l'avance se refait encore");
    expect(await fluid.stage((seconds) => seconds >= 8)).toBe(true);
    expect(opening).not.toHaveBeenCalled();
  });

  it("l'ouverture de l'original coupée par le réseau se retentera ; une piste refusée passe la main", async () => {
    const { fluid, onError } = await onLight();
    await fluid.rebuild(light(5000).session, { track: OTHER.number });
    await until(() => fluid.leadS > 12, "l'avance se refait");
    const opening = vi.spyOn(paths, "choosePlaybackPath").mockRejectedValueOnce(new ReadAbandoned());
    expect(await fluid.stage(() => true)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    opening.mockRejectedValueOnce(new Error("Aucun chemin de lecture disponible"));
    expect(await fluid.stage(() => true)).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Aucun chemin"), "playback", undefined, expect.any(String));
  });

  it("la piste change encore pendant que l'original s'ouvre : ce qui s'ouvrait est fermé", async () => {
    const { next, opening } = reopened();
    const { fluid } = await onLight();
    await fluid.rebuild(light(5000).session, { track: OTHER.number });
    await until(() => fluid.leadS > 12, "l'avance se refait");
    let go = () => {};
    opening.mockImplementation(() => new Promise((resolve) => (go = () => resolve({ path: "remux", remuxer: next, plan: PLAN } as unknown as ChosenPath))));
    const staged = fluid.stage(() => true);
    await fluid.rebuild(light(6000).session, { track: SOUND.number });
    go();
    expect(await staged).toBe(false);
    expect(next.close).toHaveBeenCalledTimes(1);
  });

  it("rendue pendant que la lecture en cours s'arrête : elle ne prend pas la place, celle qui joue continue", async () => {
    const { fluid, video, onError } = await onLight();
    const before = fluid.onScreen;
    expect(await fluid.rebuild(light(5000).session, { track: OTHER.number, cancelled: () => true })).toBe(false);
    expect(await fluid.toLight(light(6000).session, true, () => true)).toBe(false);
    for (let at = 101; at < 110; at += 1) {
      video.advance(at);
      await pause(2);
    }
    await until(() => fluid.leadS > 12, "l'avance se refait");
    expect([fluid.onScreen, fluid.track]).toEqual([before, SOUND.number]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("suspendue, la version qui joue ne demande plus rien ; reprise, elle continue sans trou", async () => {
    const { fluid, video } = await playing();
    await fluid.rebuild(light(2000).session);
    await until(() => fluid.leadS > 12, "l'avance se refait");
    fluid.suspendLight(true);
    await pause(30);
    const sent = () => now().sourceBuffers[0].labels.length;
    const length = sent();
    for (let at = 101; at < 108; at += 1) {
      video.advance(at);
      await pause(2);
    }
    expect(sent()).toBe(length);
    fluid.suspendLight(false);
    await until(() => sent() > length && fluid.leadS > 12, "l'avance se refait");
    expect(now().sourceBuffers[0].ranges).toHaveLength(1);
  });
});

describe("ce qui arrive pendant la reconstruction", () => {
  it("détruit avant ou pendant l'ouverture : ni source, ni écouteur, ni minuteur", async () => {
    for (const mute of [false, true]) {
      const { video, playback, fluid, onError } = await playing();
      const added: string[] = [];
      const { session, hold } = light(2000);
      if (!mute) hold(pause(30).then(() => {}));
      Source.mute = mute;
      const rebuilt = fluid.rebuild(session);
      if (mute) await rebuilt;
      const cleared = vi.spyOn(globalThis, "clearTimeout");
      playback.destroy();
      vi.spyOn(video, "addEventListener").mockImplementation((type: string) => void added.push(type));
      const { plays } = video;
      if (!mute) expect(await rebuilt).toBe(false);
      await pause(60);
      if (mute) expect(cleared).toHaveBeenCalled();
      expect(video.source).toBeNull();
      expect(added).toEqual([]);
      expect(video.plays).toBe(plays);
      expect(now().sourceBuffers).toEqual([]);
      expect(onError).not.toHaveBeenCalled();
      expect(fluid.gone).toBe(true);
      Source.mute = false;
      vi.restoreAllMocks();
    }
  });

  it("un saut écrit sur l'élément vide est servi, une seule fois", async () => {
    const { video, fluid } = await playing();
    const { session } = light(2000);
    await fluid.rebuild(session);
    video.currentTime = 300;
    await until(() => fluid.joins === 1 && fluid.leadS > 5, "arrivé");
    expect(video.currentTime).toBe(300);
    expect(labels()).toEqual([2099, 2099]);
    expect(fluid.onScreen).toBe(session);
  });

  it("un saut demandé à la source attend qu'elle soit ouverte", async () => {
    const { video, playback, fluid } = await playing();
    await fluid.rebuild(light(2000).session);
    await playback.seek(300);
    await until(() => fluid.joins === 1 && fluid.leadS > 5, "arrivé");
    expect(video.currentTime).toBe(300);
  });

  it("deux sauts relatifs pendant la réouverture s'ajoutent, et la position rendue est la leur", async () => {
    const { video, playback, fluid } = await playing();
    video.advance(100);
    await fluid.rebuild(light(2000).session);
    expect(video.currentTime).toBe(0);
    for (const expected of [110, 120]) {
      void playback.seek(playback.position + 10);
      expect([playback.position, playback.seekPending]).toEqual([expected, true]);
    }
    await until(() => fluid.joins === 1 && fluid.leadS > 5 && !playback.seekPending, "arrivé");
    expect([video.currentTime, playback.position]).toEqual([120, 120]);
  });

  it("une source neuve refusée passe la main, sans se dire perdue, et sans perdre la position", async () => {
    const { video, playback, fluid, onError } = await playing();
    video.advance(103);
    onError.mockImplementation(() => expect(playback.position).toBe(103));
    Source.refuse = AAC;
    expect(await fluid.rebuild(light(2000).session)).toBe(true);
    await until(() => onError.mock.calls.length > 0, "l'hôte est prévenu");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain("reconstruction impossible");
    expect([onError.mock.calls[0][1], playback.lost, fluid.gone, playback.position]).toEqual(["playback", false, true, 103]);
  });

  it("un segment introuvable : l'erreur remonte, et le film joue toujours sur l'ancienne source", async () => {
    const { video, fluid, onError } = await playing();
    const { session, hold } = light(2000);
    const lost = Promise.reject(new Error("segment allégé 404"));
    lost.catch(() => {});
    hold(lost);
    await expect(fluid.rebuild(session)).rejects.toThrow("segment allégé 404");
    expect([Source.all.length, video.paused, fluid.gone, fluid.onScreen]).toEqual([1, false, false, null]);
    expect(onError).not.toHaveBeenCalled();
    expect(await fluid.rebuild(light(3000).session)).toBe(true);
  });
});
