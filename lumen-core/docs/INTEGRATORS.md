# Notes for integrators

What changes, version by version, for a project that embeds `lumen-core` outside the Jellyfin plugin. Versions are the
tags of this repository. Only [`src/index.ts`](../src/index.ts) is the contract: anything imported from `src/engine/` or
`src/support/` directly may change without a line here. To start, copy [`examples/player.ts`](../examples/player.ts); every option is in [`OPTIONS.md`](OPTIONS.md).

**The rule.** Whatever is added for slow connections is an option, off by default, listed here under *New, off by default*.
Fixes are not options: the ones a host can notice are under *Behaviour*.

**Version numbers.** The npm package carries the plugin's version without its fourth number: `lumen-core` 0.1.31 is the engine
of Lumen 0.1.31.0. From 0.1.22 on, the third number changes for fixes and additions, the second when code that worked has to
be edited: `^0.1.31` never brings you a breaking change. A type that becomes stricter counts as one.

**When you update**, with npm, there is nothing else to do than install. From the sources, take the engine's whole `src/` at one version, with the four files served as they are
(`truehdWorker.mjs`, `truehd-wasm.mjs`, `ac3dts-wasm.mjs`, `aac-wasm.mjs`): the bundle and those files go together. Their
names have not changed since before 0.1.18.0; `build.mjs` changed in 0.1.31.0, take it too. Change `configureHost({ build })` too: what the engine
remembers about a browser is tied to it. If your own type check covers these sources, include `src/types/` and use
TypeScript 6: version 5.9 reports two errors in `audioTranscode.ts`, the same ones since before 0.1.18.0.
A host that remembers which files were refused should forget them at each update.

## 0.1.31.0

One fix in the package, nothing to edit.

**Package.**
- **The TrueHD and AC-3/DTS decoders are no longer emitted twice by bundlers.** The worker was given their address, and the
  main-thread fallback imported the same files: Vite, webpack and Next.js made a file of the first and a chunk of the second. There, both
  now use the address. A Vite build is 1.5 MB smaller (0.66 MB compressed), and so is the cache of an application that
  precaches its files. A film never downloaded both. The decoders are the same files, byte for byte, and so is the decoded sound.
  Thanks to the author of [Seedy](https://github.com/Arkmind/seedy) for the report.
- **With esbuild or Rollup alone, nothing changes.** They do not follow `new URL("./file", import.meta.url)`, and keep the decoders as
  imported chunks: the sound is decoded on the main thread. To decode in the worker, copy `truehdWorker.mjs`, `truehd-wasm.mjs`
  and `ac3dts-wasm.mjs` from the package's `dist/` next to your bundle.

**Behaviour.**
- A server that sends `.mjs` files with the wrong type still gets its sound: the browser refuses the worker, and the fallback reads
  the decoder again and imports it as JavaScript, from a `blob:` address. Under a Content Security Policy that needs `script-src blob:`;
  sending `.mjs` as `text/javascript` is better, and keeps the decoding in the worker.

## 0.1.30.0

Additions only, nothing to edit.

**Behaviour.**
- **Fragmented MP4 and MOV files play.** They were declined with `container-unsupported`; they now go through the same
  remux as the others, read by a module (31 KB) loaded only when such a file opens. A `sidx` or an `mfra` gives the seek
  points; without a usable one the film plays from the start, and past the first second a seek reports `noIndexSeek` and an
  audio change `noIndexAudio`, as for a WebM without an index. A file still being written is read at the length it had on
  opening. Encrypted files are still declined. See [Fragmented MP4 and MOV input](ENGINE.md#fragmented-mp4-and-mov-input).
- **A seek requested just after a pause is kept.** `playback.seek()` called during a pause taken within a second and a half
  of a start was undone, and playback went back to where it was paused. A seek set on the element itself never had this
  fault.
- **A line already on screen at a seek target is shown.** After a seek not yet loaded, or opening mid-film, a subtitle
  that began before the keyframe reading resumes from was missing until the next one (plain text and styled). It is now
  read back alone through the file's index: two small range requests, only when such a line exists. Files whose index
  does not name subtitle blocks behave as before.

**New, off by default.**
- **A ready-made player**, in a separate entry: `import "@lk59/lumen-core/player"` defines `<lumen-player>`, a complete
  player (controls, audio and subtitle menus, clearer dialogue, speed, keyboard and touch, full screen and full window on
  iPhone, resume, four languages), and exports `LumenPlayer`, the same without any interface. It uses only the public API;
  `lumen-core.js` is unchanged for a page that does not load it, and `lumen-player.js` adds 97 KB (30 KB compressed). See
  [`PLAYER.md`](PLAYER.md).
- **ASS/SSA subtitles with their styling**, in a separate entry: `import("@lk59/lumen-core/ass")`. Fonts attached to the file,
  colours, positions, karaoke, signs, drawn by libass (WebAssembly) in a worker, timed on the picture. Nothing of it is
  downloaded unless the host imports it, and the 1.4 MB module only when a styled track is selected. Every refusal is a
  rejected promise with a code (`styled-not-ass`, `styled-load-failed`…): keep the plain text then. Four more files to serve
  from `dist/` (`lumen-ass-worker.js`, `jassub-worker.js`, `jassub-worker.wasm` as `application/wasm`, `lumen-ass-font.woff2`).
  See [`STYLED-SUBTITLES.md`](STYLED-SUBTITLES.md).
- **`RemuxPlayback.styledSubtitles(track)`**, which that entry reads: the track's header, its blocks with their original
  fields, its attached fonts on demand. Types `StyledSubtitleFeed`, `StyledBlock`, `StyledEvent`, `AttachedFont`,
  `AttachedFontLimits` are exported. `lumen-core.js` grows by 4.1 KB; the rest is loaded at the first call.
- **`<lumen-player>` draws them** when given the entry's factory: `player.styledSubtitles = createStyledSubtitles`.
  The layer sits under the controls and menus and never takes the pointer; without the property nothing of the entry
  is fetched and ASS tracks show as plain text. See [`STYLED-SUBTITLES.md`](STYLED-SUBTITLES.md#with-lumen-player).

**Package.**
- **`@lk59/lumen-core/player`** and **`@lk59/lumen-core/ass`** are entries of the npm package, with their types. The player's
  is marked as having side effects, so a bundler keeps a bare `import "@lk59/lumen-core/player"`.
  `document.createElement("lumen-player")` is typed as `LumenPlayerElement`.

## 0.1.29.0

One fix, nothing to edit, and one new error code.

**Behaviour.**
- **A picture the browser accepts and throws away no longer loads forever.** Firefox for Mac, up to 163, does not recognise the
  CRA key frames of HEVC (fixed upstream for 164). Many files have a single IDR, at the very start: playback froze after about
  thirty seconds, or never started when resuming, while the sound kept loading. The engine now looks at the fact, whatever the
  browser and the codec: a picture buffer still empty after eight accepted segments. It tries once more, then calls `onError`
  with the code `image-not-kept`, kind `"playback"` and `facts.rebuildUseless`. A host that already hands over on that fact has
  nothing to do.
- **Hand over with the picture re-encoded.** A server that copies the same picture into HLS would run into the same defect.

## 0.1.28.0

Maintenance, nothing to edit: `@wasm-audio-decoders/flac` goes from 0.2.11 to 0.2.12. The decoded sound is the same, bit for
bit, on the FLAC tracks we compared (mono, stereo, 5.1).

## 0.1.27.0

Two fixes, nothing to edit.

**Behaviour.**
- A server may answer a range with fewer bytes than asked, with an exact `Content-Range` (Tauri's `asset:` protocol stops at
  1,024,000 bytes). The engine now asks for the rest. It used to ask for the same piece without end: no picture, no error.
- `openWithRelay` with `recover` and no `fallback`: when `recover` returns `false` while the file is opening, `playback` now
  rejects with the engine's error. It used to resolve to `null`, and the error was lost.

## 0.1.26.0

Documentation only: the engine is the same as 0.1.25.0.

- [`OPTIONS.md`](OPTIONS.md) lists every option on one page, and now travels with the npm package, together with `RELAYS.md`.

## 0.1.25.0

Nothing has to be edited, and a file that played before plays the same way. More files play, so a host that sent VP9, WebM, MP3,
PCM or Vorbis elsewhere before asking can now ask.

**New: formats**, each on the browsers that play it.

- **Containers**: WebM. One recorded without an index, as `MediaRecorder` writes them, plays from the start, without seeking, and
  its duration grows as it loads. If a plain `<video src>` already plays the file, you do not need the engine for it.
- **Video**: VP9, profile 0 and profile 2 in 10-bit, in Matroska, WebM and MP4. It is copied, like H.264, HEVC and AV1. VP8 is still
  refused with `video-unsupported`.
- **Sound**, decoded then re-encoded like DTS:
  - MP3, where the browser has `AudioDecoder`. MP2 is still refused.
  - PCM in mono, stereo, 5.1 and 7.1, from Matroska, MP4 and MOV. Any other channel count is refused, and so is a 5.1 or a 7.1 in
    an MP4 or a MOV that does not state the order of its channels.
  - Vorbis, where the browser decodes it: mono and stereo, and 3.0 and 5.1 except in Safari.
- **Subtitles**: WebVTT tracks inside a WebM or a Matroska are in `subtitleTracks`, with the other text tracks.
- In a file with several audio tracks, one of these can now be the track that opens, if the language or the default flag points at it.

**New, off by default.**

- **Relays**: `openWithRelay` opens a file with up to two functions of yours, `fallback` for what the engine declines and `lighter` for
  a slow connection. `followLighter` is the second one alone, for a host that keeps its own opening. [`RELAYS.md`](RELAYS.md) says who
  does what and gives the HTTP contract, with an example server. `probePlaybackPath`, `FluidSwitch` and `FluidHost` have not changed.
- **Image subtitles** (PGS of Blu-rays, VobSub of DVDs, in Matroska): create one `ImageSubtitles` per film with the `<video>`, give it
  to every opening as `imageSubtitles`, choose a track with `select(number)`, and `destroy()` it at the end. The tracks are in
  `playback.imageSubtitleTracks`; `subtitleTracks` still holds text only. Make the video's parent full screen, not the `<video>`: the
  pictures are beside it. Details in [`ENGINE.md`](ENGINE.md#image-subtitles).
- [`examples/player.ts`](../examples/player.ts) uses both. If you copied the previous one, your copy still works; `handOver` is now
  `relay.fallback`.

**Behaviour**, only after a real failure of the sound.

- **The encoder fails** although the browser said it would work: the next plan is tried, the same channels in the other codec, then
  fewer channels. The page remembers the plan that failed. An encoder that never answers gets one more plan, so such an opening may
  take 16 seconds to fail instead of 8. When nothing works, the error is the same.
- **The browser refuses a sound copied as it is**, before the first picture: `takeCopyRefusal(message)` answers `true`, once, for
  AC-3, E-AC-3 and FLAC as well as for AAC. Reopen, and the track is decoded. Call `noteCopyWorked()` at the first picture. These are
  the new names of `takePceCopyRefusal` and `notePceCopyWorked`, which still work: if you call them already, there is nothing to do.
  A failure of the picture or of the network never counts. The refusal is remembered for this browser and your
  `configureHost({ build })`.

## 0.1.24.0

Nothing has to be edited.

- **New**: every error has a stable code. `errorCode(error)` gives it for what `probePlaybackPath` and `start` reject with, and
  `onError` receives it as a fourth argument. The type is `ErrorCode`, the list is in [`ENGINE.md`](ENGINE.md#error-codes).
  Codes may be added, never renamed: keep a default case.
- The messages have not changed by a character. If you compare them with strings, that still works, and the code replaces it.

## 0.1.23.0

The first version on npm: `npm install @lk59/lumen-core` replaces a build from the sources. What you import is the same, from
`"@lk59/lumen-core"`.

Nothing changes without `fluid: true`, and nothing has to be edited.

- **New**: `FluidSwitch.changeTrack(track)`, for a viewer who picks another audio track while a lighter version plays or is being
  prepared (`fluid.trackStep` is then not `null`). `track` is the track's number in the file. Your `negotiate` must ask for the track the viewer
  has just picked: store it before the call. The promise gives a `TrackChange` (new exported type): on `"original"` or `"failed"`, reopen the
  file on that track as you do today; on the others, there is nothing to do. The previous track is still heard for a few seconds: show that the choice is taken.
- **Behaviour**, with `fluid: true`: on a link far too weak for the file, the lighter version prepared during the opening is kept and used.

## 0.1.22.0

**Breaking, types only.** At run time existing code keeps working.

- `disk` option: `verify()` returns `boolean` instead of `void`. `false` means "this is another file, my copy is void".
  Returning nothing is still read as "same file". Only a TypeScript host that provides `disk` has to change.
- `PathProbe` has a new member, `readShare()`. Only code that builds a `PathProbe` itself (a test double) has to add it.

**Behaviour.** No option involved; check these if your host does its own recovery.

- **A source closed by the platform is reported at once**, through `onError(message, "playback")`, also when paused or when the
  page is hidden. It used to wait for the next failed append. `playback.lost` then stays true, and `playback.position` keeps
  the last known position instead of 0. If you also check `lost` when the page comes back, make sure that one loss gives one
  reopening, and wait for the page to be visible: a hidden page loses the next source too, and your retries run out.
  Do not read `video.paused` at that moment to know whether to resume: the browser may just have paused the element itself.
- **A decoding failure is reported even when nothing is left to load.** Firefox and Chromium keep the source open behind it, and only
  the next append used to tell: near the end of a film, the picture froze without a word. Once the film has played, an
  element in error now gives one `onError(message, "playback")`, with `lost` true and `position` where it stopped.
- **A file that is gone is no longer a network failure.** Repeated 404 or 410 now reject with an ordinary error, or arrive as
  `"playback"`, instead of `NetworkUnavailable` / `"network"`. A host that remembers refusals will remember this one.
- **`onError` can carry `facts.rebuildUseless === true`**: reopening would fail again at the same place. Hand over at once, as
  for `facts.unreadableZone`.
- An audio track that ends before the picture no longer freezes the film: the engine asks for a reopening, which re-encodes the
  track and completes it with silence.
- When the host does not choose the track, a commentary or an audio description is no longer picked while the language has
  another one. `audioTrackNumber` and `pickAudioTrack` are obeyed as before.
- External subtitles: WebVTT times without hours are read, and so are SRT files whose blank lines contain spaces.

**New, off by default.**

- `fluid: true`: a lighter version on a slow connection, and back, in the same player. It does nothing without a `FluidSwitch`,
  which you create, and a server that encodes. Where buffers cannot change codec
  (WebKit on Linux), the engine leaves it off by itself and `playback.fluid` is `null`: do not test `SourceBuffer` yourself, on iPhone it
  answers no while `ManagedSourceBuffer` answers yes. Start from [`examples/slow-connection.ts`](../examples/slow-connection.ts).
  New exports: `FluidSwitch`, `FluidHost`, `FluidLive`, `FluidState`, `Negotiated`, `FluidLog`, `LighterStep`, `LightUnfit`,
  `SoundTooHeavy`, `lighterMaxWidth`, `lighterAudioBps`, `isWebKit`, `diagBegin`, `diagEnd`, `diagLinkMeasure`.
- `prepare: AbortSignal`: open a file while another player is still playing. The start position is read ahead,
  `probe.readShare()` says how far it has got, and the signal cuts everything until `start` is called.

  Compress the playlist (`Content-Encoding: gzip`): one that repeats a long address per segment weighs more than a megabyte for a
  film, and the picture stays frozen while it arrives. Two things a host sees with this option on. A reopening that has played nothing and received nothing for 48 s now calls
  `onError(message, "network")`: hand over, or reopen when the network is back, as for an outage during the film. Without
  the option, opening is still yours to bound. And chunks of the file are read as streams once the film has started, so a request can be cut in the
  middle of its body when the link drops: that is the engine making room, not an error.
  A film opened on a link too weak for it now starts in the lighter version, possibly before any picture of the file: create the
  `FluidSwitch` as soon as `start` resolves, before you await `playback.openingHold()`, as the example does. Your
  `FluidHost.playback()` must return the `RemuxPlayback` itself, or an object that also has `openingHold()`: a start being held is told
  from a pause that way. Until the first picture, a link that has shown nothing gets the file in ranges of 128 KB instead of
  1 MB, one at a time. One that answers fast gets whole chunks, then the usual read-ahead, from the second request on.
- `LinkShaper.transfer` receives a fourth argument, `onBytes`, which it may ignore. Call it with what has arrived while you wait, and
  `fluid` judges your simulated link as fast as a real one.

**Licence.** From this version the engine (`lumen-core/`) is MPL-2.0 instead of AGPL-3.0: your application keeps its own
licence. The npm package, `@lk59/lumen-core`, starts at 0.1.23.

**New, informative.** `playback.fluid` (`null` without the option) and `playback.reclaimed` (the source was taken back by the
platform, as opposed to a decoding failure).

**Weight.** The entry module and the chunks it loads at once go from 66 to 88 KB (minified, gzip); from 64 to 74 KB when your
bundler drops the exports you do not import. This includes the fixes. The decoders loaded on demand are not counted.

## 0.1.21.0

Recommended: **protects against damaged or forged files**. No change in the API.

- A forged file can no longer make the page download or hold gigabytes, nor freeze it with a crafted subtitle.
- Old Matroska files whose frames have their first bytes stripped (header compression) are played with their sound.

## 0.1.20.0

No change in the API. The audio decoders are rebuilt from FFmpeg 7.1.6: **replace the WebAssembly files together with the
bundle**. A channel missing from a damaged AAC frame is now silence.

## 0.1.19.0

Recommended: **protects against damaged or forged files**. No change in the API.

- An enormous size declared in a Matroska header is no longer downloaded.
- An index entry that points outside the file no longer ends the film on a seek.

## 0.1.18.0

- **New exports**: `takePceCopyRefusal(message)` and `notePceCopyWorked()`. Some AAC tracks are copied as they are and refused
  by some browsers before the first picture. Ask on each failure of an opening; if the answer is `true`, reopen once, and the
  track is decoded instead. Call the second one at the first picture. Without these calls such a file fails as it did before.
