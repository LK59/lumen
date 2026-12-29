# Relays: plugging your server and your other player into the engine

The Lumen playback engine (`lumen-core`) reads a file from an address and plays it. Two things are beyond it: **making a lighter version** when the
connection cannot carry the file, and **playing a file it declines**. A *relay* is the object by which your application brings
one, the other, or both. Leave a function out and the engine behaves exactly as it does without a relay.

No particular media server is needed. Jellyfin is one possible relay among others: it is what the
[Lumen for Jellyfin](https://github.com/LK59/lumen) plugin plugs in.

Every other option is in [Every option](OPTIONS.md).

## Who does what

| | What the engine does | What your application does | What your server does |
|---|---|---|---|
| **Playing the file** | Reads it by byte ranges, remuxes it, converts the sound if the browser needs it | Gives the address, draws the controls, calls `video.play()` | Serves the file and honours `Range` |
| **The connection weakens** | Measures the link, decides when to ask and for what bitrate, joins the lighter version in the same `<video>`, steps down or up, tries the file again and comes back to it | Passes the request on: `lighter(request, signal)` | Encodes on demand, and stops when told to |
| **The file is declined, or playback fails** | Releases everything, then says why, where, and on which tracks | Reopens if it is worth it, otherwise opens its other player: `fallback(failure)` | Whatever that other player needs |

## The smallest example

```js
import { configureHost, openWithRelay } from "@lk59/lumen-core";

configureHost({ build: "my-app 1.0.0" }); // once per page; `requestHeaders` too if your server wants a token

const film = openWithRelay({
  video,
  streamUrl: "/files/film.mkv",
  startSeconds: 0,
  relay: {
    fallback: ({ code, atSeconds, audio }) => otherPlayer.open("film.mkv", atSeconds, audio?.index ?? 0),
  },
});

const playback = await film.playback; // null: `fallback` has it, or you called `film.stop()`
if (playback) {
  await (playback.openingHold() ?? Promise.resolve());
  await video.play();
}
// when the viewer leaves: film.stop(), instead of playback.destroy()
```

Add `lighter` to the same object for slow connections. [`examples/slow-connection.ts`](../examples/slow-connection.ts) has it
written for the HTTP contract below, in twenty lines.

## `fallback(failure)`

Called **at most once** per opening, whether the file was refused at once or playback failed an hour later. The `<video>` element is
already yours again.

| Field | |
|---|---|
| `code` | A stable [error code](ENGINE.md#error-codes). `network`: nothing is wrong with the file, offer to try again. `session-ended`: sign-in page. `file-missing`: say so. Most others: your other player |
| `atSeconds` | Where the film was, or where it was asked to start |
| `audio`, `subtitle` | The chosen tracks, `{ number, index }`: the engine's number, and the rank among the file's tracks of that kind from 0. For `audio`, that is FFmpeg's `0:a:N`; `subtitle` counts text tracks only. `null` when there is none, `index: null` when the file was refused before its tracks were read |
| `canReopen` | Reopening at the same place is likely to work |
| `message` | The engine's sentence, in French, for your logs |

Many failures are cured by reopening: a phone that took the source back, a decoder that gave up. For those, pass
`recover: (failure) => boolean`. It is asked first: return `true` and reopen, and `fallback` is not called.
[`examples/player.ts`](../examples/player.ts) does this, three times at most in three minutes. Without `recover`,
every failure goes straight to `fallback`. With `recover` and no `fallback`, returning `false` while the file is opening
rejects `film.playback` with the engine's error: nobody took it, so you have to.

## `lighter(request, signal)`

Return `{ playlistUrl, stop }`. Return `null` if this film will never have a lighter version: it is not asked for again. Throw if it is
only not possible now: the engine asks again about a minute later, and after two failures in a row stays with the file until the next opening.
`signal` fires when the answer is no longer worth waiting for. If yours comes anyway, `stop` is called.

`onSource("light" | "original")` tells you what plays, `allowed: () => boolean` is your "automatic quality" setting, `log` receives
what the engine decides. The bitrate of the file is worked out from its size and duration; give `fileBps` if you know better.

If you already have your own opening, keep it: open with `fluid: true` and call `followLighter(playback, { video, lighter })` as soon as
`start` resolves. It returns what stops it. For full control, `FluidSwitch` is still there, underneath.

## The HTTP contract

The engine imposes no route: it needs a playlist address. This is the contract `examples/slow-connection.ts` speaks and
[`examples/lighter-server/`](../examples/lighter-server/server.mjs) implements. If your server already encodes on demand, only the first exchange has to be
translated; what the playlist and its segments must be is not negotiable.

**Asking.** `POST /lighter`, `application/json`:

```json
{
  "file": "film.mkv",
  "startSeconds": 1284.5,
  "totalBps": 3000000,
  "maxWidth": 1280,
  "audio": { "index": 0, "codec": "eac3", "copy": true, "bps": null, "channels": null }
}
```

| Field | Meaning |
|---|---|
| `file` | Yours: whatever names the film on your server |
| `startSeconds` | Where to **start encoding**, on the film's clock. Not where the playlist starts |
| `totalBps` | Picture and sound together, from 350 000 up. A ceiling to hold, not an average to reach |
| `maxWidth` | Never enlarge: a smaller film keeps its width |
| `audio` | `null` for a silent film. `index` counts the file's audio tracks from 0. `copy: true`: copy that track, whose codec is `codec`; if you cannot, encode it in AAC. `copy: false`: AAC. `bps` and `channels`, when given, are to be obeyed; `null`, you choose |

**Answering.** `201` with two addresses, relative to the server or absolute:

```json
{ "playlist": "/lighter/5f0c/film.m3u8", "stop": "/lighter/5f0c" }
```

| Status | Meaning for the player |
|---|---|
| `404`, `410`, `415`, `422` | **Final** for this film: no lighter version, do not ask again |
| anything else, `503` first | **Not now**: too many encoders, a server that restarts |

**The playlist.** HLS, a media playlist or a master with one variant.

- Fragmented MP4: one `#EXT-X-MAP`, H.264 **SDR** 8-bit video (convert HDR), at most one audio track, both in the same segments.
- **The whole film from the first answer**: every segment from 0 to the end, `#EXTINF` included, even though almost none exists yet. The engine
  finds its place by adding durations. It reads the playlist once and never refreshes it.
- **The film's clock**: a segment listed at 1284 s carries the timestamps of 1284 s, wherever the encoder started. In `tfdt` itself, not
  in an edit list of the header: with ffmpeg, that takes `-hls_segment_options movflags=+frag_discont`. ffprobe shows the right time either way.
- Segments of about 3 s, each starting on a keyframe. Constant length: cut by the clock, not by the scene.
- Compress it (`Content-Encoding: gzip`): a long film lists thousands of addresses, over a connection that is slow by definition.

**The segments.** A `GET` for a segment that is not ready **waits, without sending its headers**, until it is complete: the engine counts the time
before the headers as the encoder's, and the time after as the connection's. Give up with a `503` before 30 s. A `GET` far from where the
encoder is, after a seek, moves it there. The first segment is asked for before the `#EXT-X-MAP` header. The engine sends your
`requestHeaders` with all of them.

**Stopping.** `DELETE` on the `stop` address, answered `204`. A closed tab may never send it: also stop an encoder that nobody has
asked anything for a minute. Keep the addresses valid after that, and start again at the next request: the viewer may only have paused.

**Two at a time.** One playback has two versions open for a few seconds when it changes from one bitrate to another. Count
on two encoders per viewer.

## The example server

One file, Node and ffmpeg, no dependency. It shows the contract; it is not meant to be exposed as it is, since it knows nothing of your users.
It is in the [repository](https://github.com/LK59/lumen/tree/main/lumen-core/examples/lighter-server), not in the npm package.

```sh
MEDIA_ROOT=/path/to/films node examples/lighter-server/server.mjs   # http://127.0.0.1:8390/lighter
```

Its answers must reach the page under its own origin (a `/lighter` rule in your reverse proxy), or set `ALLOW_ORIGIN`.

## Limits

- **`lighter` needs an index in the file and `changeType` in the browser.** Without either, the engine leaves it off by itself and the
  film plays as before. That is the case of WebKit on Linux.
- **Safari changes audio codec with a short visible cut**, because it cannot do it inside a buffer. Copying the track when `copy` is `true`
  avoids it. The API described here was tried in Chromium and Firefox, not in Safari.
- **Codecs of the buffer.** H.264 with AAC, AC-3, E-AC-3 or FLAC sound. HEVC is read too, but the engine does not ask for it, and does not
  tell you whether this browser takes it.
- **Another audio track during a lighter version** reopens the file on that track, then steps down again if it has to. To change it without
  leaving the lighter version, use `FluidSwitch.changeTrack`.
- The film's own subtitles go on during a lighter version only as far as the file has been read; a separate subtitle file always does.
- One playback at a time in a page.
