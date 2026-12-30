# Styled ASS subtitle benches

What the `ass` entry ([`docs/STYLED-SUBTITLES.md`](../../docs/STYLED-SUBTITLES.md)) is measured with, in real
browsers (Playwright's Chromium, Firefox and WebKit). Every figure in that document comes from here.

## Files

`make-media.sh <folder> dist/lumen-ass-font.woff2` writes them, with ffmpeg (libass, libx264, libx265, libopus),
mkvmerge and python3. The ASS tracks come from `make_ass.py`.

| File | What it is for |
|---|---|
| `styled.mkv` | 20 s of flat grey, Opus, an ASS track (two styles, `\pos`, `\move`, `\frz`, `\fad`, a box, `\kf` karaoke, a `\p1` drawing, a font the file does not carry) with DejaVu Serif attached, and a SubRip track |
| `external.ass` | The same track as a separate file |
| `sync.mkv` | 120 s, every frame carries its number as a 10-bit barcode; an ASS track draws the same number for each frame just below. Two Opus tracks (for the audio track change) |
| `sync-hevc.mkv` | The same in HEVC (a longer presentation delay) |
| `player.mkv` | `sync.mkv` plus a SubRip track reading "TEXTE SIMPLE" for the whole film, for `player.mjs` |
| `heavy.mkv` | A loaded karaoke: 30 lines on screen, three layers each, blur, `\kf` and `\t` changing every frame (3 600 lines) |
| `long.mkv`, `long-ffmpeg.mkv` | 120 s, a keyframe every 2 s, an ASS and a SubRip track of six-second lines each starting 1.3 s before a keyframe; muxed by mkvmerge and by ffmpeg |
| `broken.mkv` | An ASS track whose header libass refuses |
| `ref/*.png` | ffmpeg's `subtitles` filter (libass) on `styled.mkv`, in RGB, at the compared instants, at 1280, 640 and 2560 wide |

## Running

```sh
docker run --rm --name lumen-ass-bench --cpus 4 --shm-size 1g --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD":/app:ro -v <files>:/media:ro -v <output>:/out -w /app \
  -e PROFILE=chromium -e STAGES=first,smoke,compare,sync,layout,rebuild,fallback,off,cost,leak \
  mcr.microsoft.com/playwright:v1.66.1-noble node benches/ass/bench.mjs
```

`PROFILE` is `chromium`, `firefox` or `webkit`; `SYNC_FILE=sync-hevc.mkv` runs `sync` on the HEVC file. Build `dist/`
first. One JSON line per measurement in `<output>/<profile>.jsonl`, screenshots and difference images next to it.

| Stage | What it measures |
|---|---|
| `first` | The first picture of a brand-new renderer is on screen at the first screenshot |
| `smoke` | A track is drawn; which files were fetched |
| `compare` | Screenshots against ffmpeg's frames: mean difference, share of ink pixels more than 32/255 off. 1280, 640, 2560 at density 2, and the separate file |
| `sync` | Subtitle number minus picture number: paused at six instants (seeks included), playing at 1×, 2×, 0.5×, after a seek, and without removing the presentation delay (the gap this correction removes) |
| `layout` | Element and canvas boxes at 900 wide, a square box, `object-fit: cover`, the parent in full screen |
| `rebuild` | Ten audio track changes (the player is rebuilt): time to the first drawn picture, sync, workers left, layers left after `destroy` |
| `fallback` | Damaged header, SubRip track, missing separate file: the code, and the plain text still shown |
| `off` / `on` | With the option off, no request of the entry; on, its files only once a track is selected |
| `cost` | 20 s of playback with and without styling, WebGL and 2D: time per render in the worker, libass's share, busy share, dropped frames, long tasks, heaps |
| `seekline` | A seek into the middle of a long line, loaded or not, forward and backward, and opening mid-line: the plain text (`subtitleAt`) and the styled layer both show it (`LONG_FILE` picks the file) |
| `leak` | Twenty rebuilds with and without styling: main heap growth (Chromium) |

### `<lumen-player>` with the entry plugged in

`player.mjs` drives `test-page/player-ass.html` (the element from `dist/lumen-player.js`, `styledSubtitles` set to
`createStyledSubtitles`) with the real mouse, on `player.mkv`, same container and `PROFILE` as above, output in
`<output>/player-<profile>.jsonl`:

- the ASS track chosen in the menu is drawn on the picture, one layer next to the `<video>` inside the shadow root,
  barcodes in step paused, after seeks by the seek bar both ways, and after an audio track change (rebuild);
- the layer never takes the pointer: a click on a drawn line reaches the player, the menu opens whole above it, and
  the same holds with the controls hidden;
- back to SubRip (the layer hidden, plain text shown), then to None (neither);
- the layer follows the picture when the element is resized, in element full screen, and in full window (a page
  where `document.fullscreenEnabled` is false);
- two players in a page: only one plays at a time (see "One player per page" in `docs/ENGINE.md`), the preempted one
  keeps no layer and no worker, the reopened one draws in step;
- `remove()` leaves no layer, canvas or worker (workers are counted in Chromium only);
- without the plug (`?styled=0`, on `styled.mkv`): no request for the entry and the ASS track shown as plain text.

The containers have no GPU: WebGL there is software (SwiftShader, llvmpipe), which the entry detects and replaces by the
2D canvas, so `cost` with WebGL asked measures the 2D canvas too.
