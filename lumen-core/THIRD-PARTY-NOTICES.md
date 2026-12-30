# Third-party components

`lumen-core` is MPL-2.0. The bindings compiled into the FFmpeg decoders have the same author and are covered by it too. Its build includes these components, each under its own licence. The full texts are in
`licenses/`.

| Component | Where | Licence | Source |
|---|---|---|---|
| FFmpeg 7.1.6 (`libavcodec`, `libavutil`), built without GPL parts | `truehd-wasm.mjs`, `ac3dts-wasm.mjs`, `aac-wasm.mjs` | LGPL-2.1-or-later | [ffmpeg.org](https://ffmpeg.org/releases/); build scripts in [Laterna](https://github.com/LK59/laterna/tree/dea9b35f/tools), under `truehd-wasm`, `ac3dts-wasm` and `aac-wasm` |
| Emscripten runtime | the same files | MIT | [emscripten](https://github.com/emscripten-core/emscripten) |
| libFLAC | the `lumen-flac-*` chunk | BSD-3-Clause | [xiph/flac](https://github.com/xiph/flac) |
| `@wasm-audio-decoders/flac`, `@wasm-audio-decoders/common` | the same chunk | MIT | [wasm-audio-decoders](https://github.com/eshaz/wasm-audio-decoders) |
| `codec-parser` | the same chunk | LGPL-3.0-or-later | [codec-parser](https://github.com/eshaz/codec-parser) |
| `@eshaz/web-worker` | the same chunk | Apache-2.0 | [web-worker](https://github.com/eshaz/web-worker) |
| `simple-yenc` | the same chunk | MIT | [simple-yenc](https://github.com/eshaz/simple-yenc) |
| Lucide icons (paths copied inline; a few derived from Feather) | `lumen-player.js` | ISC (Feather-derived icons: MIT) | [lucide](https://github.com/lucide-icons/lucide) |

### The optional `@lk59/lumen-core/ass` entry (styled ASS subtitles)

Loaded only by a host that imports `lumen-ass.js`; the files below are served next to it and fetched only when a styled ASS
track is selected. `jassub-worker.js`, `jassub-worker.wasm` and `lumen-ass-font.woff2` are copied byte for byte from the
npm package `jassub@2.5.41` (SHA-256 checked by `build.mjs`). The package declares, for the compiled module:
`LGPL-2.1-or-later AND (FTL OR GPL-2.0-or-later) AND MIT AND MIT-Modern-Variant AND ISC AND NTP AND Zlib AND BSL-1.0`.

| Component | Where | Licence | Source |
|---|---|---|---|
| JASSUB 2.5.41 (the compiled module's bindings, and the three bitmap renderers bundled in `lumen-ass-worker.js`) | `jassub-worker.js`, `jassub-worker.wasm`, `lumen-ass-worker.js` | MIT | [ThaUnknown/jassub](https://github.com/ThaUnknown/jassub), npm `jassub@2.5.41` |
| libass (git `7c6e8349`, 0.17.5+) | `jassub-worker.wasm` | ISC | [libass/libass](https://github.com/libass/libass) |
| FreeType (git `0a0221a1`) | the same file | FTL (chosen over GPL-2.0-or-later); its bundled zlib code under Zlib | [freetype](https://gitlab.freedesktop.org/freetype/freetype) |
| HarfBuzz (git `30485ee8`) | the same file | MIT-Modern-Variant ("Old MIT") | [harfbuzz/harfbuzz](https://github.com/harfbuzz/harfbuzz) |
| FriBidi 1.0.16 (git `68162bab`) | the same file | LGPL-2.1-or-later | [fribidi/fribidi](https://github.com/fribidi/fribidi) |
| Brotli (git `028fb5a2`), for WOFF2 fonts | the same file | MIT | [google/brotli](https://github.com/google/brotli) |
| Emscripten runtime | `jassub-worker.js`, `jassub-worker.wasm` | MIT | [emscripten](https://github.com/emscripten-core/emscripten) |
| Liberation Sans 2 (fallback font) | `lumen-ass-font.woff2` | OFL-1.1 | [liberationfonts](https://github.com/liberationfonts/liberation-fonts) |

Portions of this software are copyright © 2006-2026 The FreeType Project (www.freetype.org). All rights reserved.

`jassub-worker.wasm` and its loader are a separate file that the worker loads by URL: you can replace them with your own
build of JASSUB 2.5.41 (its `Dockerfile` and submodules at the versions above), as the LGPL allows. The JASSUB main class
and worker are not used: the first imports a GPL-3.0 polyfill, the second fetches missing fonts from a third-party service.

The FFmpeg decoders are separate files: you can replace them with your own build of the same interface.
