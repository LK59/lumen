# Lumen playback engine

`lumen-core` plays MKV and MP4 files **as they are** in the browser. It reads the file by byte ranges, remuxes it into
fragmented MP4 for the page's own `<video>` element, and decodes the audio the browser cannot play (TrueHD, DTS, AC-3,
E-AC-3, FLAC) in WebAssembly. The video is never re-encoded, and the server only sends bytes.

It is the engine of [Laterna for Jellyfin](https://github.com/LK59/laterna) and of the
[Lumen for Jellyfin](https://github.com/LK59/lumen) plugin. It needs neither of them, nor Jellyfin.

## Five-minute guide

**1. Install it.**

```sh
npm install @lk59/lumen-core
```

**2. Check the two requirements.** The page is served over `https:` or from `localhost` (browsers hide the audio encoder
elsewhere), and the server of the file honours `Range`: `curl -I -H "Range: bytes=0-1" <url>` answers `206`.

**3. Play a file.**

```js
import { configureHost, probePlaybackPath } from "@lk59/lumen-core";

// Once per page. `build` names your version: what the engine remembers about a browser is tied to it.
configureHost({ build: "my-app 1.0.0", requestHeaders: () => ({ /* Authorization: … */ }) });

const video = document.querySelector("video");
try {
  const probe = await probePlaybackPath({
    streamUrl: "/files/film.mkv",
    startSeconds: 0,
    onError: (message, kind) => console.warn("playback stopped:", kind, message),
  });
  const playback = await probe.start(video);
  await (playback.openingHold() ?? Promise.resolve());
  await video.play();
} catch (refusal) {
  // This file is not for this path, and the message says why: hand it to your other player.
  console.info(refusal.message);
}
```

**4. Know the three rules.**

- Seek with `playback.seek(seconds)`, not with `video.currentTime`.
- `playback.requestAudioTrack(n)` may answer `"rebuild"`: destroy the playback and open again with `audioTrackNumber: n`.
- Call `playback.destroy()` before you open another file.

**5. Take the complete host.** [`examples/player.ts`](https://github.com/LK59/lumen/blob/main/lumen-core/examples/player.ts),
also in this package, reopens after a loss, tells a refused file from a lost network, and changes audio track. Copy it.

A lighter version for slow connections exists too. It is an option, off by default, and needs a server that encodes:
[`examples/slow-connection.ts`](https://github.com/LK59/lumen/blob/main/lumen-core/examples/slow-connection.ts).

## Bundlers

Nothing to configure in Vite or webpack 5: both were tried, in development for Vite and in production for both. The engine loads
its decoders by URL, relative to its own module, so without a bundler serve the `dist/` folder whole and flat.

With a Content Security Policy, decoding audio needs `worker-src blob:` and `script-src 'wasm-unsafe-eval'`.

## What it plays

The browser decodes the video, so the browser decides: H.264, HEVC and AV1 where it accepts them, HDR10 and Dolby Vision
included. Anything else is refused with a reason, before playback starts, for your other player to take over. These reasons
are in French for now: keep them for your logs, and show the viewer a sentence of your own. The
[full table](https://github.com/LK59/lumen#what-it-can-play) and the
[engine reference](https://github.com/LK59/lumen/blob/main/lumen-core/docs/ENGINE.md) have the details.

## Versions

The package follows the plugin: `lumen-core` 0.1.23 is the engine of Lumen 0.1.23.0. The contract is what the package
exports, nothing else.

- The **third** number changes for fixes and additions: `^0.1.23` receives them.
- The **second** number changes when code that worked has to be edited: `^0.1.23` does not receive it.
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
