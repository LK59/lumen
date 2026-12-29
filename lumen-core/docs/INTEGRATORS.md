# Notes for integrators

What changes, version by version, for a project that embeds `lumen-core` outside the Jellyfin plugin. Versions are the
tags of this repository. Only [`src/index.ts`](../src/index.ts) is the contract: anything imported from `src/engine/` or
`src/support/` directly may change without a line here. To start, copy [`examples/player.ts`](../examples/player.ts).

**The rule.** Whatever is added for slow connections is an option, off by default, listed here under *New, off by default*.
Fixes are not options: the ones a host can notice are under *Behaviour*.

**Version numbers.** The npm package carries the plugin's version without its fourth number: `lumen-core` 0.1.24 is the engine
of Lumen 0.1.24.0. From 0.1.22 on, the third number changes for fixes and additions, the second when code that worked has to
be edited: `^0.1.24` never brings you a breaking change. A type that becomes stricter counts as one.

**When you update**, with npm, there is nothing else to do than install. From the sources, take the engine's whole `src/` at one version, with the four files served as they are
(`truehdWorker.mjs`, `truehd-wasm.mjs`, `ac3dts-wasm.mjs`, `aac-wasm.mjs`): the bundle and those files go together. Their
names, and `build.mjs`, have not changed since before 0.1.18.0. Change `configureHost({ build })` too: what the engine
remembers about a browser is tied to it. If your own type check covers these sources, include `src/types/` and use
TypeScript 6: version 5.9 reports two errors in `audioTranscode.ts`, the same ones since before 0.1.18.0.
A host that remembers which files were refused should forget them at each update.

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
