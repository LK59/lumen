// OPTIONAL. When the connection cannot carry the file, play a lighter version of it, then come back to the file, without a
// new player. Nothing here is needed to use the engine, and nothing is asked of your server while the connection is good.
//
// It needs a server able to encode on demand. This one speaks the HTTP contract of
// https://github.com/LK59/lumen/blob/main/lumen-core/docs/RELAYS.md, which the example `lighter-server/` implements in one
// file; if yours has its own way of doing it, only `lighterFrom` changes.
import type { PlaybackRelay } from "../src/index";
import { FilmPlayer, type FilmPlayerOptions } from "./player";

/** `file`: how your server names the film. The engine sends your `requestHeaders` with the playlist and its segments; send them here too. */
export function lighterFrom(endpoint: string, file: string, headers: () => Record<string, string> = () => ({})): NonNullable<PlaybackRelay["lighter"]> {
  return async (request, signal) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ file, ...request }),
      signal,
    });
    // `null`: never for this film. An error: not now, the engine will ask a second time.
    if ([404, 410, 415, 422].includes(res.status)) return null;
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const { playlist, stop } = (await res.json()) as { playlist: string; stop: string };
    const url = (path: string) => new URL(path, new URL(endpoint, location.href)).href;
    return { playlistUrl: url(playlist), stop: () => void fetch(url(stop), { method: "DELETE", headers: headers(), keepalive: true }).catch(() => {}) };
  };
}

/** The player of `player.ts`, with the lighter version added: one more function in its relay. */
export function slowConnectionPlayer(options: FilmPlayerOptions, endpoint: string, file: string): FilmPlayer {
  return new FilmPlayer({ ...options, relay: { ...options.relay, lighter: lighterFrom(endpoint, file) } });
}
