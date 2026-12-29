// A complete host for lumen-core: open a file, play it, seek, change audio track, hand over, destroy.
// Copy it, and point the import at your build (`./lumen-core.js`) or at the engine's sources.
//
//   configureHost({ build: "my-app 1.2.0", requestHeaders: () => ({ Authorization: `Bearer ${token()}` }) }); // once per page
//
//   const player = new FilmPlayer({ video, streamUrl: "/files/42", handOver: (why, message, at, code) => { /* see HandOver */ } });
//   await player.open(startSeconds);
//   player.audioTracks; player.changeAudio(3); player.seek(1200); player.destroy();
//
// The page must be a secure context (https: or localhost), and the server must honour `Range`.
import {
  errorCode,
  NetworkUnavailable,
  notePceCopyWorked,
  probePlaybackPath,
  SessionEnded,
  takePceCopyRefusal,
  type ErrorCode,
  type PlayerTrack,
  type PlayerWarning,
  type RemuxPlayback,
  type RemuxPlaybackOptions,
} from "../src/index";

/**
 * Why the engine stopped.
 * - `file`: this file is not for this path. Give it to your other player (a server transcode, for instance).
 * - `network`: nothing is wrong with the file. Offer to try again; do not remember it as refused.
 * - `session`: access has ended (only if you configured `sessionEnded`). Send the viewer to your sign-in page.
 */
export type HandOver = "file" | "network" | "session";

export interface FilmPlayerOptions {
  video: HTMLVideoElement;
  streamUrl: string;
  /**
   * Called at most once per `open`, with everything already released: the element is yours again.
   * `why` is enough to act; `code` lets you tell the viewer more, in your words. `message` is for your logs.
   */
  handOver: (why: HandOver, message: string, atSeconds: number, code: ErrorCode) => void;
  /** A code, not a sentence: say it in the viewer's language. */
  onWarning?: (warning: PlayerWarning) => void;
  /** Any other engine option: `knownSize`, `fileVersion`, `audioPreferences`, `pickAudioTrack`… */
  engine?: Partial<RemuxPlaybackOptions>;
  /** Called for each playback, reopenings included. What it returns runs just before that playback is destroyed. */
  onPlayback?: (playback: RemuxPlayback) => (() => void) | void;
}

const MAX_REOPENINGS = 3;
const REOPENING_WINDOW_MS = 180_000;

export class FilmPlayer {
  private playback: RemuxPlayback | null = null;
  private detach: (() => void) | void = undefined;
  /** Every answer that arrives late is compared with it: only the latest opening may act. */
  private opening = 0;
  private starting: Promise<unknown> = Promise.resolve();
  private reopenings: number[] = [];
  /**
   * What the viewer asked for. Not `video.paused`: a browser that loses its source pauses the element by itself, and the film
   * would then reopen paused.
   */
  private paused = false;
  private listening = new AbortController();

  constructor(private readonly options: FilmPlayerOptions) {}

  /** Opens at `startSeconds`. Never rejects: a refusal goes to `handOver`. */
  open(startSeconds = 0): Promise<void> {
    this.reopenings = [];
    return this.load(startSeconds, undefined, false);
  }

  get audioTracks(): PlayerTrack[] {
    return this.playback?.audioTracks ?? [];
  }

  get currentAudioTrack(): number | null {
    return this.playback?.currentAudioTrack ?? null;
  }

  /** The film's position. Read this one, not `video.currentTime`. */
  get position(): number {
    return this.playback?.position ?? 0;
  }

  /** Never write `video.currentTime`: the engine has to move its reader first. */
  async seek(seconds: number): Promise<void> {
    await this.playback?.seek(seconds);
  }

  /** The only way to change track is to reopen on it, at the same position. */
  changeAudio(trackNumber: number): void {
    const { playback } = this;
    if (!playback) return;
    if (!playback.canCarryAudio(trackNumber)) return this.stop("file", "this audio track cannot be played here", playback.position, "audio-unsupported");
    // "refused" has been explained through `onWarning`, and `null` means there is nothing to do.
    if (playback.requestAudioTrack(trackNumber) !== "rebuild") return;
    void this.load(playback.position, trackNumber, this.paused);
  }

  destroy(): void {
    this.opening += 1;
    this.release();
  }

  private async load(startSeconds: number, audioTrackNumber: number | undefined, paused: boolean): Promise<void> {
    const opening = ++this.opening;
    const current = () => opening === this.opening;
    const { video, streamUrl } = this.options;
    this.release();
    this.paused = paused;

    let pictured = false;
    // An AAC track with an unusual channel description is copied as it is. A browser that refuses it does so before the
    // first picture; the engine remembers it, and the same opening then decodes the track.
    const retryDecoded = (message: string) => {
      if (pictured || !takePceCopyRefusal(message)) return false;
      void this.load(startSeconds, audioTrackNumber, paused);
      return true;
    };

    try {
      const probe = await probePlaybackPath({
        ...this.options.engine,
        streamUrl,
        startSeconds,
        startPaused: paused,
        ...(audioTrackNumber === undefined ? {} : { audioTrackNumber }),
        onWarning: this.options.onWarning,
        onError: (message, kind, facts, code) => {
          if (current() && !retryDecoded(message)) this.failed(message, kind, facts, startSeconds, code);
        },
      });
      // One `start` at a time on an element: destroying a late one would empty the element under its successor.
      await this.starting;
      if (!current()) return probe.discard();
      const started = probe.start(video);
      this.starting = started.catch(() => {});
      const playback = await started;
      if (!current()) return playback.destroy();
      this.playback = playback;
      this.detach = this.options.onPlayback?.(playback);

      const { signal } = this.listening;
      const onPlaying = () => {
        pictured = true;
        notePceCopyWorked();
      };
      video.addEventListener("playing", onPlaying, { once: true, signal });
      video.addEventListener("play", () => (this.paused = false), { signal });
      video.addEventListener("pause", () => (this.paused ||= !video.error && !playback.lost), { signal });

      // Holds a start from zero until the first picture is there.
      await (playback.openingHold() ?? Promise.resolve());
      // `play()` rejects when the browser blocks autoplay: that is for your play button, not a refusal of the file.
      if (current() && !paused) await video.play().catch(() => {});
    } catch (error) {
      if (!current()) return;
      const message = error instanceof Error ? error.message : String(error);
      if (retryDecoded(message)) return;
      this.stop(error instanceof SessionEnded ? "session" : error instanceof NetworkUnavailable ? "network" : "file", message, startSeconds, errorCode(error));
    }
  }

  /** The playback has stopped for good. Reopening at the same place is usually enough. */
  private failed(message: string, kind: "network" | "playback" | undefined, facts: Record<string, unknown> | undefined, startSeconds: number, code?: ErrorCode): void {
    const at = this.playback?.position ?? startSeconds;
    // The engine knows that reopening would fail again at the same place.
    if (facts?.unreadableZone === true || facts?.rebuildUseless === true) return this.stop("file", message, at, code);

    const track = this.playback?.currentAudioTrack ?? undefined;
    const opening = this.opening;
    const reopen = () => {
      if (opening !== this.opening) return;
      const now = Date.now();
      this.reopenings = this.reopenings.filter((past) => now - past < REOPENING_WINDOW_MS);
      if (this.reopenings.length >= MAX_REOPENINGS) return this.stop(kind === "network" ? "network" : "file", message, at, code);
      this.reopenings.push(now);
      void this.load(at, track, this.paused);
    };
    // A phone takes the source away from a hidden page, and would take the next one too: wait for the viewer.
    if (kind !== "network" && document.visibilityState === "hidden") document.addEventListener("visibilitychange", reopen, { once: true });
    else reopen();
  }

  private stop(why: HandOver, message: string, atSeconds: number, code: ErrorCode = "unknown"): void {
    this.destroy();
    this.options.handOver(why, message, atSeconds, code);
  }

  private release(): void {
    this.listening.abort();
    this.listening = new AbortController();
    this.detach?.();
    this.detach = undefined;
    this.playback?.destroy();
    this.playback = null;
  }
}
