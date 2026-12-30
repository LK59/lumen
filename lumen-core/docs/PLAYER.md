# The ready-made player (`@lk59/lumen-core/player`)

A complete video player on top of the Lumen playback engine, in two layers from one entry:

- **`<lumen-player>`**, a custom element: controls, menus, subtitles, keyboard, touch and full screen, in a shadow root.
- **`LumenPlayer`**, the class behind it, without any interface: for a host that draws its own controls.

The entry is a separate file, `dist/lumen-player.js`. It imports the engine (`./lumen-core.js`) without bundling it, so a page
that uses both loads the engine once, and a page that uses only the engine loads nothing of the player.

## Install and serve

```sh
npm install @lk59/lumen-core
```

```js
import "@lk59/lumen-core/player"; // defines <lumen-player>
```

Without a bundler, serve the package's `dist/` folder whole and flat, and load the element from it:

```html
<script type="module" src="/lumen/lumen-player.js"></script>
<lumen-player src="/films/film.mkv" title="My film" lang="en"></lumen-player>
```

The engine's requirements stay the same: the page is served over `https:` or from `localhost`, and the file's server answers
`206` to `Range` requests. `.mjs` files go out as `text/javascript`. `configureHost` (a token, a build name) is optional; call
it before the first file opens, as described in the [five-minute guide](../npm-readme.md).

The element is a block in 16:9 by default, as wide as its container; set its `width`, `height` or `aspect-ratio` to change that.

## The element

### Attributes

| Attribute | What it does |
|---|---|
| `src` | The file. Changing it opens the new one |
| `title` | Shown in the bottom row, and the element's accessible name |
| `poster` | Picture shown before the first frame |
| `start` | Starting second; without it, the saved position when `resume` is set, else 0 |
| `muted` | Starts muted |
| `lang` | `en`, `fr`, `es` or `de` for the interface and the track labels. Without it, the document's `lang`, then English |
| `dialogue` | Clearer dialogue at the start: `off`, `on` or `strong` |
| `seek-step` | Seconds of the back and forward buttons, 10 by default |
| `hide` | Controls to leave out, separated by spaces: `seek-buttons volume audio subtitles settings speed dialogue pip fullscreen title time remaining ends-at onscreen` |
| `closable` | Shows a close button; it fires `lumen-close`, and the host decides what to do |
| `resume`, `resume-key` | Remembers the position on this device; the key is `resume-key`, or `src`. Read when the element is connected |

Playback starts as soon as the file is open where the browser allows autoplay. Where it does not, the player waits on its play
button, which is not an error.

### Properties

Set them before the element is inserted, or at least before `src`: `relay`, `engineOptions` and `styledSubtitles` apply from
the next file opened.

| Property | Type | What it does |
|---|---|---|
| `src` | `string` | Same as the attribute |
| `player` | `LumenPlayer \| null` | The class below, for everything the attributes do not say. Created once the element is connected |
| `strings` | `Partial<PlayerStrings>` | Replaces some of the interface texts (`STRINGS.en` lists them all) |
| `subtitles` | `ExternalSubtitle[]` | SRT or WebVTT files beside the film. Given after the opening, they are added to the list |
| `styledSubtitles` | `StyledSubtitleFactory \| null` | Draws ASS/SSA tracks with their styling, see [Subtitles](#subtitles) |
| `onScreen` | `OnScreenSource \| null` | The "On screen" row, see [On screen](#on-screen) |
| `relay` | `PlaybackRelay` | The engine's relay: a lighter version on a slow connection, another player for a declined file ([RELAYS.md](RELAYS.md)) |
| `engineOptions` | `Partial<RelayedOptions>` | Any other engine option, passed as is ([OPTIONS.md](OPTIONS.md)) |

```js
import "@lk59/lumen-core/player";

const element = document.createElement("lumen-player");
element.setAttribute("lang", "fr");
element.subtitles = [{ url: "/films/film.en.srt", language: "en" }];
element.engineOptions = { audioPreferences: { audioLanguage: "fr", subtitleLanguage: null, subtitleMode: null, playDefaultAudioTrack: false } };
element.src = "/films/film.mkv";
document.body.append(element);
element.addEventListener("lumen-statechange", (event) => {
  if (event instanceof CustomEvent) console.log(event.detail.state);
});
```

### Events

Every event of the class is fired by the element too, prefixed with `lumen-` so that none collides with a DOM event, as a
`CustomEvent` that bubbles out of the shadow root: `lumen-statechange`, `lumen-timeupdate`, `lumen-tracks`, `lumen-error`,
`lumen-fallback`, and so on (see [Events](#events-1)). Plus `lumen-close`, from the close button. `durationchange` and
`progress` stay on the class.

### Look

The shadow root takes no outside style except through these:

- CSS variables: `--lumen-accent` (played part of the bar, check marks; white by default), `--lumen-text`, `--lumen-text-dim`,
  `--lumen-glass` (background of the controls), `--lumen-glass-border`, `--lumen-glass-blur`, `--lumen-menu-bg`, `--lumen-font`,
  `--lumen-subtitle-color`, `--lumen-subtitle-shadow`, `--lumen-subtitle-font`, `--lumen-backdrop` (behind the video, black).
- `::part()`: `stage`, `video`, `subtitles`, `controls`, `top`, `center`, `bottom`, `title`, `seekbar`, `menu`, `onscreen`, `error`.

```css
lumen-player { --lumen-accent: #e50914; --lumen-font: "Inter", sans-serif; }
lumen-player::part(title) { font-weight: 700; }
```

### Mouse, touch and keyboard

- Mouse: a click on the picture plays or pauses, a double click toggles full screen. The controls show when the mouse moves
  and leave after 3 s of stillness during playback, never while paused, with a menu open or with the keyboard inside.
- Touch: a tap shows or hides the controls, the seek bar is dragged, a vertical swipe opens or closes "On screen".
- Keyboard, with the focus inside the element: Space or K play and pause, ← → (or J L) seek by `seek-step`, Page Up and
  Page Down by 60 s, Home and End, 0 to 9 jump to 0 to 90 %, ↑ ↓ volume, M mute, F full screen, C subtitles on and off,
  I "On screen", Escape closes a menu.

The seek bar is a `slider` with a spoken value, the menus are `menu` and `menuitemradio` with arrow keys, and changes of
track, dialogue mode and errors are announced to screen readers.

## The class: `LumenPlayer`

```ts
import { LumenPlayer } from "@lk59/lumen-core/player";

const video = document.querySelector("video")!;
const player = new LumenPlayer({ video, frame: video.parentElement! });
player.on("statechange", ({ state }) => console.log(state));
player.on("timeupdate", ({ position, duration }) => console.log(position, duration));
await player.load({ src: "/films/film.mkv", title: "My film" });
```

Never write `video.src` or `video.currentTime` yourself: the engine feeds the element, and `seek()` goes through it.

### Options: `new LumenPlayer(options)`

| Option | Default | What it does |
|---|---|---|
| `video` | required | The `<video>` the engine feeds |
| `frame` | the video's parent | What goes full screen, with your controls inside |
| `relay` | none | The engine's relay (`lighter`, `fallback`). With `fallback`, a declined or lost file is handed to it: state `handed-over`. Without it: state `error` |
| `engine` | none | Any other engine option, passed as is |
| `resume` | `false` | `{ key?, store? }`: the position is saved every 5 s, at pause and when the page is left; forgotten before 10 s and after 95 %. `store` replaces `localStorage` (your server, for instance) |
| `onScreen` | none | See [On screen](#on-screen) |
| `styledSubtitles` | none | See [Subtitles](#subtitles) |
| `maxReopenings` | `3` | Automatic reopenings after a loss within three minutes, before the error or the fallback |
| `nativeVideoFullscreen` | `false` | See [Full screen](#full-screen) |
| `locale`, `words` | browser language | Language and words of the track labels (`setLabels(locale, words)` later) |

`configure({ relay, engine, onScreen, styledSubtitles, resume, maxReopenings, nativeVideoFullscreen })` changes them
afterwards; they apply at the next opening, `onScreen` at once. `destroy()` stops everything, saves the position and removes
the player's listeners and layers.

### Opening and playing

`load(source)` opens a file and never rejects: a failure is in `state` and `error`.

```ts
interface PlayerSource {
  src: string;
  startSeconds?: number;      // without it: the saved position if `resume` is on, else 0
  title?: string;
  knownSize?: number;         // a local file: URL.createObjectURL(file) and file.size
  fileVersion?: string;
  subtitles?: ExternalSubtitle[];
  audioTrack?: number;        // a `number` from `audioTracks`
  dialogue?: "off" | "on" | "strong";
}
```

| Member | What it does |
|---|---|
| `state` | `idle`, `opening`, `playing`, `paused`, `waiting`, `switching` (a rebuild: audio track, dialogue, reopening after a loss), `ended`, `error`, `handed-over` |
| `play()`, `pause()`, `togglePlay()` | `play()` after the end starts again; in `error`, it retries |
| `seek(seconds)`, `seekBy(delta)` | Land on the requested second; the last request wins |
| `position`, `duration`, `buffered` | On the film's clock. During a reopening, `position` gives the resume point |
| `paused`, `title` | |
| `volume` (0 to 1), `muted` | Kept from one film to the next on this device |
| `playbackRate` | 0.25 to 4 (the menu offers 0.5 to 2); kept across a rebuild |
| `error`, `retry()` | `{ code, message, retry }`. Decide on `code`; `message` is the engine's, in French, for your logs. `retry()` reopens at the last position |

### Audio tracks

`audioTracks` lists `{ number, label, language, channels, isDefault, playable, dialogueCapable }`, with `label` in the player's
language: the language, then the codec when it matters, then the channels. `currentAudioTrack` is the one playing. `selectAudioTrack(number)` reopens on that track at the
same second, paused or not, at the same speed (state `switching`). A track this browser cannot play goes to the relay's
`fallback` (code `audio-unsupported`), or fires `warning` without one.

### Subtitles

`subtitleTracks` lists `{ id, kind, label, language, forced, hearingImpaired, styled }`. `id` is the file's track number, negative
for a separate file; `kind` is `text`, `image` (PGS, VobSub, drawn by the engine) or `external`.

| Member | What it does |
|---|---|
| `selectSubtitle(id \| null)`, `currentSubtitle` | Choose a track, or none. A forced track matching the audio language is chosen by default |
| `addSubtitles({ url, language?, label? })` | Loads an SRT or WebVTT file and returns its `id` |
| `subtitleLine` | The text line to show now, `{ text, top }`; the `cue` event gives it when it changes |
| `subtitleOffset` | Seconds, -10 to 10, positive is later; text, image and styled tracks together |
| `subtitleSize` | Factor 0.5 to 2, text and image tracks |
| `setSubtitleMargin(px)` | The height of your bottom controls, so that image subtitles rise above them like the text |

`<lumen-player>` keeps a line readable in a small frame: never under 12 CSS pixels. When it does not fit above the bottom
controls, it moves to the top, between the top buttons, and hides while a menu is open; when it fits nowhere, it hides until the
controls do.

**ASS/SSA with their styling** come from a separate entry, off unless the host plugs it in. Without it, those tracks show as
plain text and nothing of the entry is downloaded. With it, the fonts attached to the file, colours, positions, karaoke and
signs are drawn by libass in a worker, on a layer next to the video that never takes the pointer:

```js
import "@lk59/lumen-core/player";
import { createStyledSubtitles } from "@lk59/lumen-core/ass";

const element = document.createElement("lumen-player");
element.styledSubtitles = createStyledSubtitles;
element.src = "/films/film.mkv";
document.body.append(element);
```

The same factory goes to the class as `styledSubtitles`. Four more files are served from `dist/`; the details, the costs and
the refusals are in [STYLED-SUBTITLES.md](STYLED-SUBTITLES.md).

### Clearer dialogue

`dialogue` (`off`, `on`, `strong`), `setDialogue(mode)` and `dialogueCapable` (the current track can be shaped). The engine
fixes this setting at the opening, so changing it reopens at the same second: a cut of one or two seconds. The choice is kept
on the device.

### On screen

The host may say who is on screen; the player shows them in a row above the controls. The function is called at most once per
second and at each seek, and only its latest answer counts. `href` makes the entry a link; `image` is shown round.

```js
import "@lk59/lumen-core/player";

const element = document.createElement("lumen-player");
element.onScreen = async (seconds, signal) => {
  const response = await fetch(`/api/cast?at=${Math.floor(seconds)}`, { signal });
  return response.json(); // [{ name: "Name", role: "Role", image: "/photos/1.jpg", href: "/people/1" }]
};
element.src = "/films/film.mkv";
document.body.append(element);
```

The class gives `onScreenPeople`, `hasOnScreen` and the `onscreen` event.

### Languages

The interface comes in English, French, Spanish and German (`STRINGS`, `stringsFor(lang, overrides)`). Track labels use the
same language: language names come from `Intl.DisplayNames`, the codec is named only when it matters, and the file's own
title is added only when two labels would be the same. Any text can be replaced through the element's `strings` property.

### Resume

With the `resume` attribute (or option), the position is saved in `localStorage` under `lumen:resume:<key>` and read when the
next `load()` has no `startSeconds`. Where storage is unavailable, nothing is saved and nothing fails. A host that keeps
positions on its server passes a `ResumeStore`:

```ts
import { LumenPlayer, type ResumeStore } from "@lk59/lumen-core/player";

const store: ResumeStore = {
  get: (key) => Number(sessionStorage.getItem(key)) || null,
  set: (key, seconds) => sessionStorage.setItem(key, String(seconds)),
  delete: (key) => sessionStorage.removeItem(key),
};
const video = document.querySelector("video")!;
const player = new LumenPlayer({ video, resume: { key: "film-42", store } });
```

### Full screen

`fullscreen`, `toggleFullscreen()` and `fullscreenMode`:

- `frame`: the browser's element full screen, with the controls and subtitles. The usual case, iPad included.
- `window`: where element full screen does not exist (iPhone, an iframe without `allow="fullscreen"`), the player fills the
  window instead: fixed position, page scrolling locked, everything kept, Escape or the same button to leave. The page is
  restored as it was, scroll position included.
- `video`: only with `nativeVideoFullscreen: true`, on iPhone, Apple's own full screen. It shows the video and its text tracks
  only: the player copies the chosen text line into a native track (a styled ASS track as plain text). Image subtitles, the
  styled layer, "On screen" and the controls do not follow.

Picture in picture: `canPictureInPicture`, `pictureInPicture`, `togglePictureInPicture()`.

### Events

`player.on(name, listener)` returns a function that removes the listener; the class is also an `EventTarget` whose events
are `CustomEvent`s carrying `detail`.

| Event | `detail` |
|---|---|
| `statechange` | `{ state, previous }` |
| `timeupdate` | `{ position, duration }`, five times a second at most, the last value of a burst always sent |
| `durationchange`, `progress` | none |
| `tracks` | `{ audio, subtitles }`, after each opening and each added file |
| `audiochange` | `{ number }` |
| `subtitlechange` | `{ id }` |
| `cue` | `{ line }`: the text line, or `null` |
| `subtitlestyle` | `{ size, offset }` |
| `volumechange`, `ratechange` | none |
| `fullscreenchange` | `{ fullscreen }` |
| `pipchange` | `{ pictureInPicture }` |
| `dialoguechange` | `{ mode }` |
| `onscreen` | `{ people }` |
| `warning` | the engine's `PlayerWarning` (`noIndexSeek`, `noIndexAudio`, `audioTrackRefused`) |
| `error` | `PlayerError` |
| `fallback` | the engine's `PlaybackFailure`, once, when a relay takes over |
| `recovering` | `PlaybackFailure`: playback was lost and reopens by itself at the same place |
| `preempted` | none: another player of the page took over |

## Limits

- **One player plays at a time in a page.** The engine's host settings are page-wide: opening a file in one player stops the
  other, which goes `idle` and fires `preempted`. Call `load()` again to take over.
- **In an iframe**, element full screen needs `allow="fullscreen"` on the iframe; without it, full window fills the iframe only.
- **Full window under a `transform`, `filter` or `contain` ancestor** relies on the Popover API to escape it. Without it
  (Safari before 17), the player stays inside that ancestor.
- **Safe areas** (the iPhone's notch and home bar) are respected only if the page has `viewport-fit=cover` in its viewport meta.
- **Firefox's picture-in-picture toggle** sits over the video and takes clicks before the page, even under the player's menus:
  a click there opens Firefox's picture in picture. Users can turn the toggle off in Firefox's settings.
- **No preview thumbnails** on the seek bar: the bubble shows the time only.
- **Apple's native full screen** (`nativeVideoFullscreen`) shows text tracks only, as described above.
