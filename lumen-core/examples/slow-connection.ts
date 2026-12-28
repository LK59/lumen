// OPTIONAL. When the connection cannot carry the file, play a lighter version of it, then come back to the file, without a
// new player. Nothing here is needed to use the engine, and none of it runs unless you open with `fluid: true`.
//
// It needs a server able to encode on demand. `POST /lighter` below is made up: replace `askServer` with your own server's
// way of doing it. What it must return is the address of an HLS playlist:
// - fragmented MP4 segments of about 3 s (`#EXT-X-MAP`), H.264 SDR video, one audio track;
// - listing the whole film from its beginning, on the file's own clock. `startSeconds` only says where to start encoding.
// The engine sends your `requestHeaders` with the playlist and its segments too.
import {
  diagBegin,
  diagEnd,
  diagLinkMeasure,
  FluidSwitch,
  isWebKit,
  lighterAudioBps,
  lighterMaxWidth,
  LightUnfit,
  networkUnstable,
  SoundTooHeavy,
  type FluidHost,
  type RemuxPlayback,
} from "../src/index";
import { FilmPlayer, type FilmPlayerOptions } from "./player";

const askServer: FluidHost["negotiate"] = async (step, startSeconds, sound, signal) => {
  // Below 1.5 Mb/s the sound becomes stereo AAC. Above, it keeps the codec that is playing.
  const audioBps = lighterAudioBps(step.targetBps);
  const audio = audioBps !== null ? { codec: "aac", channels: 2, bps: audioBps } : { codec: sound?.codec ?? "aac", copy: sound?.copied ?? false };
  const res = await fetch("/lighter", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ startSeconds, totalBps: step.targetBps, maxWidth: lighterMaxWidth(step.targetBps), audio }),
    signal,
  });
  // `LightUnfit`: never for this file, do not ask again. Any other error is tried again later.
  if (res.status === 404) throw new LightUnfit("no lighter version of this file");
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const answer = (await res.json()) as { manifestUrl: string; stopUrl: string; audioCodec: string };
  const stop = () => void fetch(answer.stopUrl, { method: "DELETE", keepalive: true }).catch(() => {});
  // Safari cannot change audio codec inside a buffer. Saying so gets the same version asked for again, in AAC, at once.
  if (isWebKit() && sound?.copied && audioBps === null && answer.audioCodec !== sound.codec) {
    stop();
    throw new SoundTooHeavy("the original sound does not fit in this bitrate");
  }
  return { manifestUrl: answer.manifestUrl, stop };
};

let sessions = 0;

/** Watches the link for one playback. Returns what stops it. */
export function followLink(playback: RemuxPlayback, video: HTMLVideoElement, fileBps: number | null, changed: FluidHost["changed"] = () => {}): () => void {
  // `null` without `fluid: true`, for a file with no index, and in a browser whose buffers cannot change codec (WebKit on Linux).
  if (!playback.fluid) return () => {};
  // Without a measuring session the link is never measured, and nothing is ever decided.
  const session = `film-${++sessions}`;
  diagBegin(session);
  const fluid = new FluidSwitch({
    negotiate: askServer,
    playback: () => playback,
    video: () => video,
    needBps: () => fileBps,
    measure: diagLinkMeasure,
    unstable: networkUnstable,
    // Your "automatic quality" setting, if you have one.
    allowed: () => true,
    blocked: () => document.visibilityState === "hidden",
    // "light" or "original", for your interface. The three others are for your logs.
    changed,
    log: () => ({ note: () => {} }),
    trace: () => {},
    report: () => {},
  });
  fluid.start();
  return () => {
    fluid.close();
    diagEnd(session);
  };
}

/** The player of `player.ts`, with the lighter version added: one option, and one object per playback. */
export function slowConnectionPlayer(options: FilmPlayerOptions, fileBps: number | null): FilmPlayer {
  return new FilmPlayer({
    ...options,
    engine: { ...options.engine, fluid: true },
    onPlayback: (playback) => followLink(playback, options.video, fileBps),
  });
}
