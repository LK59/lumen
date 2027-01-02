# Lumen playback engine

`lumen-core` plays MKV, WebM, MP4 and MOV files **as they are** in the browser. It reads the file by byte ranges, remuxes it into
fragmented MP4 for the page's own `<video>` element, and decodes the audio the browser cannot play from there (TrueHD, DTS,
AC-3, E-AC-3 and FLAC in WebAssembly). The video is never re-encoded, and the server only sends bytes.

It is the engine of [Laterna for Jellyfin](https://github.com/LK59/laterna) and of the
[Lumen for Jellyfin](https://github.com/LK59/lumen) plugin. It needs neither of them, nor any media server.

**[Try it in your browser](https://laterna.fr/en/lumen/demo/)** with a film of yours: the file stays on your device.

## Who does what

| | The engine | Your application | Your server |
|---|---|---|---|
| **Playing the file** | Reads it by byte ranges, from a URL or from a local file. Copies the picture, copies the sound or converts it | Gives the address, draws the controls | Serves the file and honours `Range` |
| **Tracks** | Lists and changes audio tracks, 5.1 and 7.1 included | The menu | |
| **Subtitles** | Reads the text ones, in the file or beside it. Draws the image ones (PGS, VobSub) when you ask for them | Draws the lines of text, and the menu | |
| **Position** | Seeks that land on the requested second | Remembers where to resume | |
| **Slow connection** (optional) | Measures the link, decides when, joins a lighter version in the same `<video>`, comes back to the file | Passes the request on: `lighter` | Encodes that version |
| **A file it declines, or a failure** | Says why with a stable code, where, and on which tracks | Reopens, or opens its other player: `fallback` | Whatever that player needs |

Tuning the buffers for each browser, iPhone included, waiting out network cuts and reading damaged files are the engine's work too.
Your side of it is [ready to copy](https://github.com/LK59/lumen/blob/main/lumen-core/examples/player.ts), or ready to use: the
package also has a complete player, below.

It is used every day: from September to December 2026 it played nearly 1,300 films and episodes in Laterna, more than 890 hours,
on about 50 devices in Safari, Chrome, Firefox and Edge.

The first playback loads about 670 KB of script (190 KB compressed). The decoders are separate, 0.5 to 1 MB each, and load only when a file needs
them (or ahead, if you call `warmPlayerDecoders`).

## Five-minute guide

**1. Install it.**

```sh
npm install @lk59/lumen-core
```

**2. Check the two requirements.** The page is served over `https:` or from `localhost` (browsers hide the audio encoder
elsewhere), and the server of the file honours `Range`: `curl -I -H "Range: bytes=0-1" <url>` answers `206`.

**3. Play a file.**

```js
import { configureHost, errorCode, probePlaybackPath } from "@lk59/lumen-core";

// Once per page. `build` names your version: what the engine remembers about a browser is tied to it.
configureHost({ build: "my-app 1.0.0", requestHeaders: () => ({ /* Authorization: … */ }) });

const video = document.querySelector("video");
try {
  const probe = await probePlaybackPath({
    streamUrl: "/files/film.mkv",
    startSeconds: 0,
    onError: (message, kind, facts, code) => console.warn("playback stopped:", code, message),
  });
  const playback = await probe.start(video);
  await (playback.openingHold() ?? Promise.resolve());
  await video.play();
} catch (refusal) {
  // This file is not for this path: hand it to your other player. The code says why.
  console.info(errorCode(refusal), refusal.message);
}
```

A file picked by the viewer plays the same way: pass `streamUrl: URL.createObjectURL(file)` and `knownSize: file.size`.

**4. Know the rules.**

- Seek with `playback.seek(seconds)`, not with `video.currentTime`.
- `playback.requestAudioTrack(n)` may answer `"rebuild"`: destroy the playback and open again with `audioTrackNumber: n`.
- Call `playback.destroy()` before you open another file. One playback at a time per page.

**5. Take the complete host.** [`examples/player.ts`](https://github.com/LK59/lumen/blob/main/lumen-core/examples/player.ts),
also in this package, reopens after a loss, tells a refused file from a lost network, and changes audio track. Copy it.

**6. Plug in your server and your other player.** `openWithRelay` opens a file with two functions of yours, both optional:
`fallback` receives what the engine declines (code, position, tracks), and `lighter` returns the address of a lighter version
when the connection is too slow for the file. Any server that encodes will do; an example with Node and ffmpeg is provided.
See [Relays](https://github.com/LK59/lumen/blob/main/lumen-core/docs/RELAYS.md) and
[`examples/slow-connection.ts`](https://github.com/LK59/lumen/blob/main/lumen-core/examples/slow-connection.ts).

**7. Turn on what you need.** Nothing is on by default: language preferences, clearer dialogue, image subtitles, the lighter version and
the rest are fields you pass at the opening. [Every option](https://github.com/LK59/lumen/blob/main/lumen-core/docs/OPTIONS.md) has its default, its
effect and code to copy.

**With a coding assistant**, give it that page first: it opens with the rules to follow and the mistakes to avoid. In a project where the
package is installed, it is also in `node_modules/@lk59/lumen-core/docs/OPTIONS.md` (from version 0.1.26).

## A ready-made player

Rather than drawing the controls yourself, take `<lumen-player>`: controls, audio and subtitle menus, clearer dialogue, speed,
keyboard and touch, full screen (full window on iPhone), resume, in English, French, Spanish or German. It is a separate file;
a page that does not import it loads nothing of it.

```js
import "@lk59/lumen-core/player";

const player = document.createElement("lumen-player");
player.src = "/files/film.mkv";
document.body.append(player);
```

`LumenPlayer`, from the same entry, is the same player without any interface. Attributes, properties, events and limits:
[the player guide](https://github.com/LK59/lumen/blob/main/lumen-core/docs/PLAYER.md).

**ASS/SSA subtitles with their styling** (attached fonts, positions, karaoke, signs) come from another optional entry,
`@lk59/lumen-core/ass`, drawn by libass in a worker: `player.styledSubtitles = createStyledSubtitles`. Without it, those tracks
show as plain text. See [styled subtitles](https://github.com/LK59/lumen/blob/main/lumen-core/docs/STYLED-SUBTITLES.md).

## Bundlers

Nothing to configure in Vite, webpack 5 or Next.js (Turbopack): all were tried in production, and Vite in development. The engine
loads its decoders by URL, relative to its own module. esbuild and Rollup alone do not follow these URLs, nor does
Vite 7 in development: TrueHD, DTS and AC-3 are then decoded on the main thread. With the first two, to decode
them in a worker, copy `truehdWorker.mjs`, `truehd-wasm.mjs` and `ac3dts-wasm.mjs` from `dist/` next to your bundle.
Without a bundler, serve the `dist/` folder whole and flat. Its `.mjs`
files must be sent as `text/javascript`: some nginx images do not know the extension, and browsers then refuse them.

With a Content Security Policy, decoding audio needs `script-src 'self' 'wasm-unsafe-eval'` and `worker-src 'self' blob:`. Without `'self'` in the
second, the worker does not start and the sound is decoded on the main thread.

## What it plays

The browser decodes the video, so the browser decides: each line below holds on the browsers that play it.

| | Played | Declined |
|---|---|---|
| Containers | MKV, WebM, MP4 and MOV (including fragmented files) | encrypted MP4 or MOV, AVI, MPEG-TS |
| Video, copied | H.264, HEVC 8 and 10-bit, AV1, VP9 (profile 0, and profile 2 in 10-bit); HDR10 and Dolby Vision | VP8, MPEG-2, MPEG-4 ASP, VC-1 |
| Sound, copied | AAC, Opus (in Safari: decoded, in mono and stereo), FLAC, AC-3, E-AC-3 | Opus beyond stereo, in Safari |
| Sound, decoded then re-encoded | TrueHD, MLP, DTS, DTS-HD; AC-3, E-AC-3 and FLAC elsewhere; MP3; PCM in mono, stereo, 5.1 and 7.1; Vorbis in mono and stereo (3.0 and 5.1 too, except in Safari) | MP2, PCM in other layouts |
| Text subtitles | SRT, ASS/SSA (as text, or with their styling through the `ass` entry), mov_text, WebVTT in a WebM or an MKV | |
| Image subtitles, in MKV | PGS (Blu-ray), VobSub (DVD), with the `imageSubtitles` option | DVB |

- PCM in a MOV or an MP4: 5.1 and 7.1 only if the file states the order of its channels.
- WebM and fragmented MP4/MOV without a usable index play from the start. Past the first second, seeking and changing the audio track need one. A fragmented file is read at the length it had on opening: reopen it for what was appended since.
- A file is declined with a reason, before playback starts, for your other player to take over. The message is in French: keep it
  for your logs, and decide on its code.

More in the [full table](https://github.com/LK59/lumen#what-it-can-play) and the
[engine reference](https://github.com/LK59/lumen/blob/main/lumen-core/docs/ENGINE.md).

## Error codes

`errorCode(error)` for a refusal, or the fourth argument of `onError` during playback. A code never changes name or meaning;
new ones may be added, so keep a default case.

| Code | What happened | What a host usually does |
|---|---|---|
| `container-unsupported`, `container-invalid`, `no-video` | Not an MKV, WebM, MP4 or MOV this engine reads, a damaged one, or no picture in it | Other player |
| `video-unsupported`, `dolby-vision-unsupported` | This browser does not play this video | Other player |
| `audio-unsupported` | This track can be neither copied nor converted here | Another track, or other player |
| `audio-encoder-missing` | The sound must be converted and the browser has no encoder, often because the page is not on `https:` | Other player |
| `audio-conversion-failed` | The conversion failed: decoder not loaded (security policy), or a stream it rejects | Other player |
| `media-source-missing` | No Media Source in this browser | Other player |
| `media-refused`, `decode-failed` | The browser refused or failed to decode what it said it accepts | Reopen at the same place, then other player |
| `image-not-kept` | The browser accepts the picture without an error and keeps none of it, twice in a row | Other player, with the picture re-encoded: a copy of the same picture would fail there too |
| `source-lost`, `playback-stuck` | The system took the source back, or playback no longer advances | Reopen at the same place |
| `unreadable-zone`, `sound-ends-early`, `no-index` | Reopening would fail again at the same place | Other player |
| `range-unsupported` | The server does not serve byte ranges | Fix the server |
| `file-missing`, `file-changed` | The file is gone, or was replaced during playback | Say so; reopen if it changed |
| `server-refused` | The server answers, and refuses (403, 500…) | Say so, or other player |
| `network` | The network does not answer | Offer to try again |
| `session-ended` | Access has ended | Sign-in page |
| `aborted` | The host cancelled the opening itself | Nothing |
| `unknown` | Nothing more precise is known | Other player, and keep the message |

## Versions

The package follows the plugin: `lumen-core` 0.1.31 is the engine of Lumen 0.1.31.0. The contract is what the package
exports, nothing else.

- The **third** number changes for fixes and additions: `^0.1.31` receives them.
- The **second** number changes when code that worked has to be edited: `^0.1.31` does not receive it.
- Each version says what a host can notice in the
  [notes for integrators](https://github.com/LK59/lumen/blob/main/lumen-core/docs/INTEGRATORS.md).

The API is still 0.x: it can change, but never silently.

## Built with Lumen

- [Laterna for Jellyfin](https://github.com/LK59/laterna): a self-hosted cinema for the whole household, where the engine comes from
- [Seedy](https://github.com/Arkmind/seedy): a Jellyfin client for the browser and Android; its web player uses Lumen

Yours too? [Open an issue](https://github.com/LK59/lumen/issues) and it will be added.

## Licence

MPL-2.0. Your application keeps its own licence. If you change Lumen's files and distribute the result, share those files
under the MPL. The components it includes keep their own licences (FFmpeg and `codec-parser` are LGPL): see
`THIRD-PARTY-NOTICES.md`.
