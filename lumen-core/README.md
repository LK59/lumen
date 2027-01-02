# Lumen playback engine (`lumen-core`)

The engine of Lumen for Jellyfin, on its own. It reads a video file **as it is** from a URL that honours `Range`,
remuxes it into fragmented MP4 for Media Source Extensions in the browser, and decodes the audio the browser
cannot play from there (TrueHD, DTS, AC-3, FLAC and others) before re-encoding it with the browser's own
`AudioEncoder`. It reads MKV, WebM, MP4 and MOV, including fragmented files; the [full table](../README.md#what-it-can-play) lists the codecs. The server
only sends bytes.

To see it play a file of yours: [the demo](https://laterna.fr/en/lumen/demo/). To use it in a project: `npm install @lk59/lumen-core`, then the [five-minute guide](npm-readme.md). This page is for working on
the engine itself.

It knows nothing about the application hosting it. What it asks of its host is in [`src/host.ts`](src/host.ts).

## Documentation

| Document | What it covers |
|---|---|
| [`npm-readme.md`](npm-readme.md) | The five-minute guide, and the front page of the npm package |
| [`docs/ENGINE.md`](docs/ENGINE.md) | The technical reference: how each module works, the rule it follows and the measurement behind it, with diagrams of the engine, of one playback, of the audio chain, of a seek and of a loss |
| [`docs/OPTIONS.md`](docs/OPTIONS.md) | Every option on one page: its default, its range, code to copy, and the rules to give a coding assistant |
| [`examples/player.ts`](examples/player.ts) | A complete host, ready to copy: open, play, seek, change track, hand over, destroy |
| [`docs/PLAYER.md`](docs/PLAYER.md) | The ready-made player: `<lumen-player>` and `LumenPlayer`, a separate entry `@lk59/lumen-core/player` |
| [`docs/STYLED-SUBTITLES.md`](docs/STYLED-SUBTITLES.md) | ASS/SSA subtitles with their styling, a separate entry `@lk59/lumen-core/ass` |
| [`docs/RELAYS.md`](docs/RELAYS.md) | Plugging in your server (a lighter version on a slow connection) and your other player: who does what, and the HTTP contract |
| [`examples/slow-connection.ts`](examples/slow-connection.ts) | Optional: the same host with a lighter version on a slow connection |
| [`examples/lighter-server/`](examples/lighter-server/server.mjs) | An example of the server side: Node and ffmpeg, no dependency |
| [`docs/INTEGRATORS.md`](docs/INTEGRATORS.md) | What changes from one version to the next for a project that embeds the engine |
| [`benches/README.md`](benches/README.md) | The byte-identity benches and the comparison against Jellyfin |
| [`../docs/jellyfin-web-bridge.md`](../docs/jellyfin-web-bridge.md) | How the Jellyfin web client hosts the engine |

## What is here

| Folder | Contents |
|---|---|
| `src/index.ts` | The public API: everything a host is allowed to import |
| `src/host.ts` | What the host provides: request headers (token), the rule for an ended session, the build name, a notice when the server refuses a range, a throttled link for benches |
| `src/relay.ts` | The short way to plug in a lighter version and another player, see [`docs/RELAYS.md`](docs/RELAYS.md) |
| `src/engine/` | The engine: containers (Matroska and WebM, MP4 and MOV), remux, Media Source handling, byte source, audio |
| `src/engine/{truehd,ac3dts,aac}/` | The WebAssembly decoders (FFmpeg) and the worker that runs them |
| `src/engine/pgs/` | Image subtitles (PGS and VobSub): reading, decoding, placement |
| `src/player/` | The ready-made player (`<lumen-player>` and `LumenPlayer`), a separate entry `@lk59/lumen-core/player` built on the public API: see [`docs/PLAYER.md`](docs/PLAYER.md) |
| `src/subtitles-ass/` | Styled ASS/SSA subtitles (libass in a worker), a separate entry `@lk59/lumen-core/ass`, off unless imported: see [`docs/STYLED-SUBTITLES.md`](docs/STYLED-SUBTITLES.md) |
| `src/support/` | Dependency-free modules the engine uses: browser engine detection, network state, link measurement, audio track choice |
| `examples/` | Integration examples, type-checked and tested with the engine |
| `tests/` | The test suite (Vitest) and its fixtures |
| `benches/` | Byte-identity benches, see [`benches/README.md`](benches/README.md), and the comparison against Jellyfin |
| `test-page/` | A page that plays a file from a URL, its byte-range server, and its scenario in a real browser |

## Commands

Nothing is installed on the host: everything runs through Docker, with the folder mounted as a volume.

```sh
run() { docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/app -w /app node:26-alpine "$@"; }

run npm install        # once
run npx tsc --noEmit   # types
run npx vitest run     # tests
run node build.mjs     # dist/
run npm run pack       # dist/, then npm/: the contents of the npm package
```

`build.mjs` produces `dist/lumen-core.js` (an ES module) and its chunks, and copies next to them, **byte for
byte**, the worker and the WebAssembly modules the engine loads by URL. It then reads back what it emitted and
fails if a URL named by the code does not exist in `dist/`, if a copied file differs from its source, if a
decoder was duplicated into a chunk, or if a file is named both by `new URL()` and by `import()`, which a bundler would emit
twice (the one guarded form that bundlers drop aside). `dist/` is served as it is, flat, from a single folder.

## Using it

```js
import { configureHost, probePlaybackPath } from "@lk59/lumen-core"; // or "./dist/lumen-core.js" after a build

configureHost({ build: "my-app 1.0.0", requestHeaders: () => ({ Authorization: `MediaBrowser Token="${token}"` }) });

try {
  const probe = await probePlaybackPath({ streamUrl, startSeconds: 0, onError: (message, kind) => { /* ... */ } });
  const playback = await probe.start(videoElement);
  await (playback.openingHold() ?? Promise.resolve());
  await videoElement.play();
  // playback.seek(s), .audioTracks, .requestAudioTrack(n), .subtitleTracks, .subtitleAt(t), .destroy()
} catch (refusal) {
  // A refusal is a named error: this file is not for this path, and the message says why.
  // It is up to the host to hand over to another player.
}
```

This is the shortest form. [`examples/player.ts`](examples/player.ts) is the one to copy: it also reopens after a loss, tells a
refused file from a lost network, changes audio track and shows image subtitles. ASS subtitles with their styling are a
separate entry, loaded only by a host that asks: [`docs/STYLED-SUBTITLES.md`](docs/STYLED-SUBTITLES.md). The lighter version for slow connections is off unless you
ask for it. Both plug in through one small object: [`docs/RELAYS.md`](docs/RELAYS.md).

Three rules of the contract, all shown in [`test-page/index.html`](test-page/index.html):

- seeks go through `playback.seek()`, not `video.currentTime`;
- `requestAudioTrack()` may answer `"rebuild"`: the host then destroys the playback and reopens with
  `audioTrackNumber` (no attempt at switching tracks inside a live buffer ever held);
- the page must be a secure context (`https:` or `localhost`): without it, `AudioEncoder` does not exist.

## The test page

```sh
docker run --rm --name lumen-test-page -p 127.0.0.1:8377:8377 -v "$PWD":/app:ro -v /path/to/media:/media:ro \
  -e MEDIA_ROOT=/media -w /app node:26-alpine node test-page/serve.mjs
# then http://localhost:8377/?url=/media/film.mkv
```

`test-page/parcours.mjs` runs the same scenario unattended (Playwright): opening, first frame, two seeks, an
audio track change, and records what the browser actually loaded and decoded.

## Origin

The engine comes from [Laterna](https://github.com/LK59/laterna) (`src/lib/webcodecs/`), extracted without any
change of behaviour: the benches in `benches/` compare its output with the original's, byte for byte. The code
comments are in French and refer to Laterna documents (`DECISIONS.md §...`, `DOC-TECH.md`); the
[engine reference](docs/ENGINE.md#where-the-code-comments-point) says which of its sections carries each rule.

[MPL-2.0](LICENSE). Laterna and the Jellyfin plugin stay under AGPL-3.0.
