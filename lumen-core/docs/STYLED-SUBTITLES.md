# Styled ASS subtitles (`@lk59/lumen-core/ass`)

An optional entry that draws the ASS/SSA subtitles of a Matroska file, or of a separate `.ass` file, the way their author
made them: fonts (the ones attached to the file), colours, positions, karaoke, animated signs. It runs libass, compiled to
WebAssembly, in a worker. It is **off by default**: without it, the engine hands the host the plain text of each line
(`subtitleAt`), as it always has.

- Nothing of it is downloaded unless the host imports the entry, and the WebAssembly module only when a styled ASS track is
  actually selected. `dist/lumen-core.js` does not import it (checked by `build.mjs`).
- Every refusal is a rejected promise with a code: the host then keeps the plain text.
- No third-party address is ever contacted. A font the file does not provide is drawn with the bundled fallback font.

## Using it

```js
import { probePlaybackPath } from "@lk59/lumen-core";

const probe = await probePlaybackPath({ streamUrl, startSeconds: 0, onError });
const playback = await probe.start(video);

// Only when the viewer asks for styled subtitles:
const { createStyledSubtitles } = await import("@lk59/lumen-core/ass");
const styled = await createStyledSubtitles(playback, video);   // rejects: keep plain text
try {
  await styled.select(track.number);                          // rejects: keep plain text for this track
} catch (refusal) {
  console.info(refusal.code);                                 // "styled-not-ass", "styled-invalid-track", …
}
styled.setOffset(0.5);                                        // viewer's offset, seconds: positive = later
styled.select(null);                                          // none
styled.destroy();                                             // with the playback
```

`select(n)` takes a number from `playback.subtitleTracks` (an ASS/SSA one), a negative id from `external`, or `null`. The
engine's own subtitle selection (`selectSubtitleTrack`) is not touched: a host that falls back to text selects the track
there as before.

`test-page/ass.html` is a minimal page that shows the option alone: a checkbox, a track menu, the text fallback.

### With `<lumen-player>`

The ready-made player takes the factory as its `styledSubtitles` property and does the rest: it creates the renderer
when a file with an ASS/SSA track opens, selects it from its subtitle menu, applies the viewer's offset, rebuilds it with
the player (audio track change) and destroys it with the file.

```js
import "@lk59/lumen-core/player";                              // defines <lumen-player>
import { createStyledSubtitles } from "@lk59/lumen-core/ass";

const player = document.createElement("lumen-player");
player.styledSubtitles = createStyledSubtitles;                // null, or never set: plain text
player.src = "/media/film.mkv";
document.body.append(player);
```

- The layer goes next to the `<video>` inside the element's shadow root, under the controls and menus, and never takes
  the pointer.
- Without the property, the entry is never fetched and ASS tracks show as plain text. To load it only when the viewer
  turns styling on, set the property later: `player.styledSubtitles = (await import("@lk59/lumen-core/ass")).createStyledSubtitles`.
  It applies from the next file opened.
- In the iPhone's system full screen, which shows only the video, the ASS track is shown as plain text through a native
  text track; in the player's full window mode it stays styled.
- One player plays at a time in a page (see "One player per page" in [`ENGINE.md`](ENGINE.md)): opening a second one
  stops the first, which keeps no layer and no worker.

`test-page/player-ass.html` is that page, measured by `benches/ass/player.mjs`.

### The contract

```ts
interface StyledSubtitleRenderer {
  readonly element: HTMLElement;          // the layer to put over the video
  select(track: number | null): Promise<void>;
  setOffset(seconds: number): void;
  destroy(): void;
}
type StyledSubtitleFactory = (playback: unknown, video: HTMLVideoElement) => Promise<StyledSubtitleRenderer>;
```

`createStyledSubtitles` is the factory with default settings; `styledSubtitles(options)` makes one with settings:

| Option | Default | What it does |
|---|---|---|
| `assetBase` | the folder of `lumen-ass.js` | Where `lumen-ass-worker.js`, `jassub-worker.js`, `jassub-worker.wasm` and `lumen-ass-font.woff2` are served |
| `external` | `[]` | Separate `.ass` files: `{ id (negative), url or text, fonts? (bytes or URLs) }` |
| `requestHeaders` | none | Headers for the separate files and their fonts (a token) |
| `fontLimits` | 64 fonts, 24 MiB each, 80 MiB in all | Bounds on the fonts attached to the film |
| `maxRenderHeight` | 2160 | Render height cap in device pixels; above it the browser scales the canvas |
| `canvas2d` | WebGL, except on WebKit and on a software WebGL | Draw with a 2D canvas |
| `onFailure` | none | Called when drawing fails after a successful `select` (out of memory): the track is dropped, go back to text |

### Error codes

| Code | Meaning |
|---|---|
| `styled-unsupported` | No `Worker`, `WebAssembly`, `OffscreenCanvas` (with `transferToImageBitmap`) or `bitmaprenderer` canvas |
| `styled-not-ass` | The track is not ASS/SSA, or its header is empty or over 4 MiB |
| `styled-load-failed` | The worker or the module could not load (network, the page's security policy, missing file) |
| `styled-invalid-track` | libass refuses the track's header: it is damaged |
| `styled-out-of-memory` | Device under 1 GB, or the WebAssembly heap could not grow |
| `styled-external-failed` | The separate file could not be read, or is over 32 MiB |
| `styled-render-failed` | Drawing failed after `select` (reported through `onFailure`) |
| `styled-destroyed` | The renderer was destroyed, or the playback does not come from this engine |

## Serving it

The four files sit next to `lumen-core.js` in `dist/`, flat, and are fetched from the same origin:

| File | Size | Gzip | When |
|---|---|---|---|
| `lumen-ass.js` | 21 KB | 6 KB | when the host imports the entry |
| `lumen-ass-worker.js` | 49 KB | 12 KB | at the first `select` of a styled track |
| `jassub-worker.js` | 80 KB | 18 KB | the same |
| `jassub-worker.wasm` | 1 410 KB | 563 KB | the same, once per page (compiled once, reused by every renderer) |
| `lumen-ass-font.woff2` | 143 KB | already compressed | the same, once per page |
| `lumen-styledStore-*.js`, `lumen-attachedFonts-*.js` | 3 KB each | | engine chunks, at the first `styledSubtitles` call |

Serve `.wasm` as `application/wasm`: otherwise streaming compilation is refused and the module is read whole first
(it still works). No `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` is needed: libass runs on one thread.

## What the engine provides: `RemuxPlayback.styledSubtitles(track)`

The renderer reads the playback through one method, additive to the existing API:

```ts
const feed = await playback.styledSubtitles(trackNumber);   // null: not ASS/SSA
feed.header;              // the track's CodecPrivate: [Script Info], styles, the Format line
feed.blocks();            // blocks read so far: { track, startMs, durationMs, data }
feed.listen(push);        // the next blocks as the film is read; returns an unsubscribe function
await feed.fonts();       // the fonts attached to the file, read now
feed.presentationDelay;   // seconds; the ASS time is video.currentTime - presentationDelay
```

- **Blocks are kept whole.** `data` is the Matroska block as written: `ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text`,
  timed on the file's clock. It is what ffmpeg hands libass (`ass_process_chunk`), and what the worker passes on
  unchanged. `parseStyledBlock` (exported by the `ass` entry) splits it into fields. A drawing with no text (`{\p1}m 0 0 l …`)
  is kept, though the plain-text path drops it.
- **Collected as the film is read**, like text lines: every sample passes through the remuxer anyway. A re-read returns the
  same blocks: kept once (track, start, ReadOrder). Past 20 000 blocks or 8 M characters, only those within 60 s behind and
  120 s ahead of the playhead remain. A block over 64 KiB is not kept.
- **Fonts are read only when asked.** Opening a file records where `Attachments` starts (in the header, or through the
  SeekHead when a muxer wrote it at the end) and nothing else. `fonts()` then reads the descriptions, keeps the fonts (by MIME
  type, or by extension when the type is generic), bounds their number, each size and the sum *before* reading any content,
  and reads each one alone, outside the block cache. A font that is refused, missing or truncated is skipped: libass falls
  back to the bundled Liberation Sans, nothing breaks.
- **Nothing changes for files without ASS, or hosts that do not use it.** The remuxer adds a `styled` field to a segment
  only when it holds ASS blocks; the store and the font reader are chunks loaded at the first `styledSubtitles` call.
  `lumen-core.js` grows by 4.1 KB (0.85 %; 1.3 KB gzip), with no extra request at startup.

## Timing

The engine shows each picture a little later than the file's clock says (the presentation delay: the reordering depth of
the first segment plus three frames, about 0.12 s on the test H.264, 0.2 s on HEVC). Lines from the file are timed on the
file's clock, so the renderer draws `mediaTime - presentationDelay - offset`, where `mediaTime` is the exact time of the
frame on screen given by `requestVideoFrameCallback` (the element's clock where that does not exist). Seeks, pauses and
speed changes need nothing more: the next presented frame carries its time. A separate `.ass` file is timed the same way.

Measured with a film whose every frame carries its number as a barcode, and an ASS track that draws the same number for
each frame (benches/ass): the subtitle's number minus the picture's.

| H.264, delay 0.12 s | Chromium | Firefox | WebKit |
|---|---|---|---|
| Paused, six instants (seeks) | 0 | 0 | 0 |
| Playing 1× (30 samples) | 0 (25), −1 (5) | 0 (16), −1 (14) | 0 (10 to 20), −1 (10 to 18) |
| Playing 2× | 0 (8), −1 (18), −2 (4) | 0 (21), +1 (7), −1 or −2 (2) | 0 (4 to 27), −1 to −3 |
| After a seek, playing | 0 (15), −1 (5) | 0 (15), −1 (5) | 0 (14), −1 (6) |
| Without removing the delay | +3 (16), +2 (4) | +3 (13), +2 (6) | +3 (20) |

On a loaded machine (another browser bench running beside it) WebKit fell to −4 at 0.5× and after a seek: the 2D canvas
took 15 ms per picture there instead of 1.5. HEVC (delay 0.2 s) is decoded here by Firefox only (Playwright's Chromium and
WebKit have no HEVC): 0 at the start and playing at 1×, but +2 frames (the line 80 ms early) after some seeks, at 2× and
0.5×. Firefox then shows an earlier picture than its clock says; the engine's plain-text lines use the same clock.

While playing, the layer can lag the picture by one display refresh (17 ms at 60 Hz): the frame callback runs once the
frame has been handed to the compositor, and the worker's canvas reaches the screen at the following refresh. Without the
correction the lag is the whole presentation delay, which the same measurement sees as three frames.

In WebKit the worker draws on its own canvas and sends every picture to the page (an `ImageBitmap` set on a
`bitmaprenderer` canvas): a page canvas handed to a worker (`transferControlToOffscreen`) did not show its first picture
there until the next one was drawn (measured on a minimal page). Chromium and Firefox keep the handed-over canvas, which
costs 2 to 6 ms less per changed picture without a GPU.

## Placement

The element covers the video's box (put it in the video's positioned parent; if the host does not place it, it is inserted
right after the video). The canvas covers the picture itself as `object-fit` lays it out: letterboxed with `contain` (the
default), overflowing and clipped by the element with `cover`. It follows size changes (`ResizeObserver`, the video's
`resize`, `fullscreenchange`), and renders at device pixels (`devicePixelRatio`), capped at `maxRenderHeight`. libass is
given the video's size as its storage size, which puts borders and blur at the scale ffmpeg uses.

**Full screen.** Make the video's parent full screen, never the video itself: an element in full screen shows only itself,
so a video in full screen hides every layer, styled subtitles included.

**iPhone.** Safari on iPhone has no element full screen: only the video can go full screen
(`webkitEnterFullscreen`), with the system player, which hides every layer. Two ways to handle it:

1. Keep playback inline and give the page a "full window" mode (the parent fixed to the viewport, `100dvh`, `playsinline`):
   the styled layer stays. This is what the engine's own player should offer on iPhone.
2. When the system player opens anyway (`webkitbeginfullscreen`), show the plain text through a `TextTrack` on the video
   (the system player draws those), and return to the styled layer at `webkitendfullscreen`.

iPad Safari has element full screen and needs neither.

## Compared with ffmpeg

Screenshots of the page against ffmpeg's `subtitles` filter (libass too) on the same file at the same instants, in RGB
(benches/ass): positions, rotation, box, karaoke, a `\move`, a fade, the attached font and the fallback font all land in
the same place. 1.5 to 3.8 % of the pixels ffmpeg inks differ by more than 32/255 (mean difference 0.7 to 2.2/255), in all
three browsers, at 1280 and 640 wide, at density 2 (2560) and for the separate `.ass` file: anti-aliasing at glyph edges.

## Cost

Measured in Playwright's browsers in a container with no GPU (WebGL there is software: SwiftShader or llvmpipe, detected and
replaced by the 2D canvas), four CPU cores, 1280×720 at density 1:

| 20 s of playback | Chromium | Firefox | WebKit |
|---|---|---|---|
| A new line every frame (`sync.mkv`): worker time per picture | 0.3 to 0.5 ms | 0.7 to 0.9 ms | 1.5 to 5 ms |
| The loaded karaoke (`heavy.mkv`): worker time per picture | 30 to 72 ms | 48 to 126 ms | 50 to 80 ms |
| Dropped frames, long tasks on the page | 0, 0 | 0, 0 | 0, 0 |

- An ordinary track changes a few times a second: libass answers "nothing changed" for the other frames and nothing is drawn.
- The loaded karaoke (30 lines on screen, three layers each, blur, `\kf` and `\t` changing every frame) is far beyond a normal
  track. The worker is saturated (58 to 98 % busy) and skips pictures, the film itself does not: the layer updates 13 to 19
  times a second instead of 25. libass takes 6 to 11 % of that time, the 2D canvas the rest; on real hardware WebGL draws on
  the GPU. Ranges are over several runs, on a shared machine.
- Memory: the WebAssembly heap starts at 64 MiB and did not grow on any bench file, plus the attached fonts (copied into it).
  The page's own heap: +1.5 to 1.7 MiB with a styled track on. Twenty audio track changes: +0.53 MiB without styling, +0.56 MiB with
  it (the growth is the engine's), one worker throughout, none and no layer after `destroy`.

## Limits

- A line that started before the place reading resumes from (a seek, an opening mid-film) is read back alone through the
  file's index, as for plain text (see ENGINE.md, *Lines begun before a seek*). A file whose index does not name its
  subtitle blocks keeps the old behaviour: that line is missing until the next one.
- Tracks compressed with zlib by their muxer (pre-2011 mkvmerge) are not inflated, as on the plain-text path.
- Fonts are not looked up on the device nor online: only the file's attachments, fonts given for a separate file, and the
  fallback font.
- Firefox with HEVC: lines up to two frames early after some seeks (see Timing).
- Not tried: a real iPhone, a real Safari, a GPU (all measurements are in Playwright's Linux browsers without one).

## Licences

The entry and the worker are MPL-2.0. The compiled module, its loader and the fallback font come byte for byte from
`jassub@2.5.41` (libass ISC, FreeType FTL, HarfBuzz MIT, FriBidi LGPL-2.1-or-later, Brotli MIT, Liberation Sans OFL-1.1):
see `THIRD-PARTY-NOTICES.md`. JASSUB's own main class and worker are not used: the first imports a GPL-3.0 polyfill, the
second looks fonts up on a third-party service.
