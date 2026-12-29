// A complete host for lumen-core: open a file, play it, seek, change audio track, reopen after a loss, hand over, destroy.
// Copy it, and point the import at your build (`./lumen-core.js`) or at the engine's sources.
//
//   configureHost({ build: "my-app 1.2.0", requestHeaders: () => ({ Authorization: `Bearer ${token()}` }) }); // once per page
//
//   const relay = { fallback: ({ code, atSeconds, audio }) => { /* open your other player there: see `fallback` below */ } };
//   const player = new FilmPlayer({ video, streamUrl: "/files/42", relay });
//   await player.open(startSeconds);
//   player.audioTracks; player.changeAudio(3); player.seek(1200); player.destroy();
//
// The page must be a secure context (https: or localhost), and the server must honour `Range`.
import {
  ImageSubtitles,
  openWithRelay,
  type PlaybackFailure,
  type PlaybackRelay,
  type PlayerTrack,
  type RelayedOptions,
  type RelayedPlayback,
  type RemuxPlayback,
} from "../src/index";

export interface FilmPlayerOptions {
  video: HTMLVideoElement;
  streamUrl: string;
  /**
   * What your application brings (`docs/RELAYS.md` in the repository). `fallback` is called at most once per `open`, with the element yours again:
   * - code `network`: nothing is wrong with the file. Offer to try again; do not remember it as refused;
   * - code `session-ended` (only if you configured `sessionEnded`): send the viewer to your sign-in page;
   * - `file-missing`: say so;
   * - any other code: this file is not for this path. Give it to your other player.
   */
  relay: PlaybackRelay;
  /** Any other option: `onWarning`, `onSource`, `knownSize`, `fileVersion`, `audioPreferences`, `pickAudioTrack`… */
  engine?: Partial<RelayedOptions>;
}

const MAX_REOPENINGS = 3;
const REOPENING_WINDOW_MS = 180_000;

export class FilmPlayer {
  private film: RelayedPlayback | null = null;
  private playback: RemuxPlayback | null = null;
  private reopenings: number[] = [];
  /**
   * What the viewer asked for. Not `video.paused`: a browser that loses its source pauses the element by itself, and the film
   * would then reopen paused.
   */
  private paused = false;
  private listening = new AbortController();
  /** One per film, given to every opening: the viewer's choice survives a reopening. */
  private readonly images: ImageSubtitles;

  constructor(private readonly options: FilmPlayerOptions) {
    this.images = new ImageSubtitles(options.video);
  }

  /** Opens at `startSeconds`. Never rejects while the relay has a `fallback`. */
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

  /**
   * Blu-ray and DVD subtitles (PGS, VobSub): pictures, drawn over the video. They are not in `playback.subtitleTracks`, which only
   * holds text. Make the video's parent full screen, not the video: the pictures are beside it.
   */
  get imageSubtitleTracks(): PlayerTrack[] {
    return this.playback?.imageSubtitleTracks ?? [];
  }

  get currentImageSubtitle(): number | null {
    return this.images.selected;
  }

  /** Shows that track, or none. Takes effect at once, in the middle of a line too. */
  showImageSubtitle(trackNumber: number | null): void {
    this.images.select(trackNumber);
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
    const { film, playback } = this;
    if (!film || !playback) return;
    if (!playback.canCarryAudio(trackNumber)) {
      this.forget();
      return film.giveUp("audio-unsupported", "this audio track cannot be played here", trackNumber);
    }
    // "refused" has been explained through `onWarning`, and `null` means there is nothing to do.
    if (playback.requestAudioTrack(trackNumber) !== "rebuild") return;
    void this.load(playback.position, trackNumber, this.paused);
  }

  destroy(): void {
    this.close();
    this.images.destroy();
  }

  private close(): void {
    this.film?.stop();
    this.forget();
  }

  private forget(): void {
    this.listening.abort();
    this.film = this.playback = null;
  }

  private async load(startSeconds: number, audioTrackNumber: number | undefined, paused: boolean): Promise<void> {
    this.close();
    this.listening = new AbortController();
    this.paused = paused;
    const { video, streamUrl, relay, engine } = this.options;
    const film = openWithRelay({
      ...engine,
      video,
      streamUrl,
      relay,
      startSeconds,
      startPaused: paused,
      imageSubtitles: this.images,
      ...(audioTrackNumber === undefined ? {} : { audioTrackNumber }),
      recover: (failure) => this.reopen(failure, audioTrackNumber),
    });
    this.film = film;
    const playback = await film.playback;
    // Every answer may arrive late: only the latest opening acts.
    if (!playback || film !== this.film) return;
    this.playback = playback;

    const { signal } = this.listening;
    video.addEventListener("play", () => (this.paused = false), { signal });
    video.addEventListener("pause", () => (this.paused ||= !video.error && !playback.lost), { signal });
    // Holds a start from zero until the first picture is there.
    await (playback.openingHold() ?? Promise.resolve());
    // `play()` rejects when the browser blocks autoplay: that is for your play button, not a refusal of the file.
    if (film === this.film && !paused) await video.play().catch(() => {});
  }

  /** The playback has stopped. Reopening at the same place is usually enough; `false` leaves it to `relay.fallback`. */
  private reopen({ canReopen, code, atSeconds, audio }: PlaybackFailure, asked: number | undefined): boolean {
    const now = Date.now();
    this.reopenings = this.reopenings.filter((past) => now - past < REOPENING_WINDOW_MS);
    if (!canReopen || this.reopenings.length >= MAX_REOPENINGS) {
      this.forget();
      return false;
    }
    this.reopenings.push(now);
    const { film } = this;
    const again = () => void (film === this.film && this.load(atSeconds, audio?.number ?? asked, this.paused));
    // A phone takes the source away from a hidden page, and would take the next one too: wait for the viewer.
    if (code !== "network" && document.visibilityState === "hidden") document.addEventListener("visibilitychange", again, { once: true, signal: this.listening.signal });
    else again();
    return true;
  }
}
