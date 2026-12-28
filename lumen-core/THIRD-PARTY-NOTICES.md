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

The FFmpeg decoders are separate files: you can replace them with your own build of the same interface.
