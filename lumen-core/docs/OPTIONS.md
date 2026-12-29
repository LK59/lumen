# Every option of the Lumen playback engine

The complete list for `@lk59/lumen-core`: what you can pass, what you get back, and code to copy. Everything named here is exported
and typed. What is not named here is not part of the contract.

An *option* is a field of the object you pass when you open a file. There is no settings file and no global switch, apart from
`configureHost`. **Leave a field out and that capability is off, or the engine decides by itself**: only `streamUrl` and `startSeconds`
are always needed.

- [For a coding assistant](#for-a-coding-assistant)
- [A complete example](#a-complete-example)
- [Once per page: `configureHost`](#once-per-page-configurehost)
- [Opening a file: `openWithRelay`](#opening-a-file-openwithrelay)
- [During playback: the `RemuxPlayback` object](#during-playback-the-remuxplayback-object)
- [Recipes](#recipes)
- [Other exports](#other-exports)

## For a coding assistant

Follow these rules and the integration works. Each one is a mistake that is easy to make.

1. Import only from `@lk59/lumen-core`. Never from a file inside `dist/`, and do not invent an option: if it is not on this page, it does not exist.
2. The page is on `https:` or `localhost`. The file's server answers `206` to a `Range` request. For another origin, it also allows the
   `Range` header and exposes `Content-Range` and `Content-Length` (CORS).
3. Call `configureHost` once, before the first opening.
4. Open with `openWithRelay`. Do not set `video.src`: the engine attaches itself to the `<video>`.
5. `await film.playback`. If it is `null`, stop there: `fallback` or `recover` has the file, or you called `stop()`.
6. `await playback.openingHold()`, then `video.play()`. `play()` rejects when the browser blocks autoplay: show a play button, do not treat it as a failure.
7. Seek with `playback.seek(seconds)` and read `playback.position`. Never write `video.currentTime`.
8. Another audio track means another opening: `film.stop()`, then `openWithRelay` again with `audioTrackNumber`.
9. End with `film.stop()`. One playback at a time per page.
10. Decide on `code`, never on `message`: messages are in French and are for logs.
11. Text subtitles are not drawn by the engine: read the line and display it. Image subtitles are drawn by the engine.

For a complete player, copy [`examples/player.ts`](../examples/player.ts) rather than writing one.

## A complete example

```ts
import { configureHost, ImageSubtitles, openWithRelay } from "@lk59/lumen-core";

// Your side: a token, another player for the files the engine declines, an element for text subtitles.
declare function token(): string;
declare function openOtherPlayer(file: string, atSeconds: number, audioIndex: number): void;
declare const line: HTMLElement;
const video = document.querySelector("video")!;

configureHost({ build: "my-app 1.0.0", requestHeaders: () => ({ Authorization: `Bearer ${token()}` }) });

const images = new ImageSubtitles(video); // one per film

const film = openWithRelay({
  // needed
  video,
  streamUrl: "/files/42",
  startSeconds: 1284,
  relay: { fallback: ({ code, atSeconds, audio }) => {
    console.info("not for this engine:", code);
    openOtherPlayer("42", atSeconds, audio?.index ?? 0);
  } },
  // optional
  audioPreferences: { audioLanguage: "en", subtitleLanguage: null, subtitleMode: null, playDefaultAudioTrack: false },
  dialogue: "on",
  imageSubtitles: images,
  onWarning: ({ code }) => console.info("warning:", code),
});

const playback = await film.playback;
if (playback) {
  // Text subtitles: choose a track, then display its line.
  playback.selectSubtitleTrack(playback.subtitleTracks[0]?.number ?? null);
  video.addEventListener("timeupdate", () => { line.textContent = playback.subtitleAt(video.currentTime) ?? ""; });

  await (playback.openingHold() ?? Promise.resolve());
  await video.play().catch(() => {}); // autoplay blocked: wait for a click
}

// When the viewer leaves:
export function leave() {
  film.stop();
  images.destroy();
}
```

## Once per page: `configureHost`

Call it before opening anything. What you do not name keeps its value.

| Option | Type | Default | What it does |
|---|---|---|---|
| `build` | `string` | `"dev"` | Your application's version. What the engine remembers about a browser is forgotten when it changes: set it for real |
| `requestHeaders` | `() => Record<string, string>` | none | Headers for every request of the engine (file, subtitles, lighter version). Called each time, so a renewed token is picked up. `Range` stays with the engine. Cookies of the same origin need nothing |
| `sessionEnded` | `(res: Response) => boolean` | none | Asked about each `401`. `true`: the sign-in is over, playback stops with the code `session-ended` |
| `rangeRefused` | `(status: number) => void` | none | Told when the server answers something other than the bytes asked for (403, 500…). The engine keeps trying; you may decide not to wait |
| `linkShaper` | `LinkShaper` | none | For tests: simulates a slow or cut connection |

## Opening a file: `openWithRelay`

`openWithRelay(options)` returns at once `{ playback, stop(), giveUp(code, message?, audioTrack?) }`. `playback` is a promise of the object
described [below](#during-playback-the-remuxplayback-object), or of `null`. `giveUp` hands the file to `fallback` yourself.

### Needed

| Option | Type | What it does |
|---|---|---|
| `video` | `HTMLVideoElement` | The element of your page. You keep its controls, its volume and its size |
| `streamUrl` | `string` | The file: an address that honours `Range`, or `URL.createObjectURL(file)` for a file of the device |
| `startSeconds` | `number` | Where to start. `0` for the beginning |
| `relay` | `PlaybackRelay` | What your application brings. `{}` is accepted: failures then reject `playback` when it opens, and only reach `onError` afterwards |

The two functions of `relay`, explained in [Relays](RELAYS.md):

| Option | Type | Default | What it does |
|---|---|---|---|
| `fallback` | `(failure) => void` | none | The engine declines the file, or playback failed. Called once at most, with `code`, `atSeconds`, `audio`, `subtitle`, `canReopen`, `message` |
| `lighter` | `(request, signal) => Promise<{ playlistUrl, stop } \| null>` | none: slow connections just wait | Turns on the lighter version for slow connections. Needs a server that encodes on demand |

### Sound

| Option | Type | Default | What it does |
|---|---|---|---|
| `audioTrackNumber` | `number \| null` | the engine chooses | Opens on that track: a `number` taken from `playback.audioTracks`. Wins over the two options below |
| `pickAudioTrack` | `(tracks) => number \| null` | none | Chooses once the file's tracks are known, for a server that only gives a rank: `(tracks) => tracks[2]?.number ?? null` |
| `audioPreferences` | `TrackPreferences \| null` | the language of the file's default track, and its best track that plays here | The viewer's language. `audioLanguage`: `"en"`, `"eng"` or `"en-US"`. `playDefaultAudioTrack: true` puts the file's own default first. The two subtitle fields are not used to open: pass `null` |
| `dialogue` | `"off" \| "on" \| "strong"` | `"off"` | Brings voices forward. Fixed for this opening: to change it, open again. `playback.canShapeDialogue(track)` says whether it has an effect on a track |

### Subtitles

| Option | Type | Default | What it does |
|---|---|---|---|
| `imageSubtitles` | `ImageSubtitles` | image tracks are skipped | Draws PGS (Blu-ray) and VobSub (DVD) subtitles of an MKV over the video. See the [recipe](#image-subtitles) |

Text subtitles need no option: they are always read.

### Speed and file identity

| Option | Type | Default | What it does |
|---|---|---|---|
| `knownSize` | `number \| null` | asked of the server | The file's size in bytes. Saves one request; give it for a file of the device (`file.size`) |
| `fileVersion` | `string \| null` | none | A version of the file, an ETag for instance. Give it if a file may be replaced under the same address |
| `startPaused` | `boolean` | `false` | You will not call `play()` right away: use it when you reopen a paused film |
| `videoRangeType` | `string \| null` | read from the file | What your server knows of the picture, in Jellyfin's words: `"SDR"`, `"HDR10"`, `"DOVI"`, `"DOVIWithHDR10"`. Only helps for Dolby Vision that the file does not declare |
| `prepare` | `AbortSignal` | none | Opens in advance while something else plays: more is read before the start. Aborting drops everything |
| `disk` | `Promise<DiskChunks \| null> \| null` | none | Advanced: pieces of the file you keep on the device |

### Slow connections, only with `lighter`

| Option | Type | Default | What it does |
|---|---|---|---|
| `allowed` | `() => boolean` | always | Your "automatic quality" setting, read again at each decision |
| `fileBps` | `number \| null` | size ÷ duration | The file's average bitrate, if you know better |
| `onSource` | `(source: "original" \| "light") => void` | none | What is playing from now on |
| `log` | `(text: string) => void` | none | What the engine decides, in French, for a log |

### Being told

| Option | Type | Default | What it does |
|---|---|---|---|
| `recover` | `(failure) => boolean` | none | Asked before `fallback`. Return `true` if you reopen the file yourself. `failure.canReopen` says whether it is worth it. `false` without a `fallback`: an opening rejects |
| `onError` | `(message, kind?, facts?, code?) => void` | none | The raw failure during playback, for a log. `recover` and `fallback` still follow |
| `onWarning` | `({ code, detail? }) => void` | none | Playback goes on, but something was refused. `noIndexSeek`: this file has no index, so no seeking. `noIndexAudio`: for the same reason, no change of audio track. `audioTrackRefused`: that track did not open, the previous one goes on |
| `onViable` | `() => void` | none | Early answer, before the opening ends: the browser accepts this file. Not a promise, `fallback` may still come |
| `onStarting` | `(startedAt: number \| null) => void` | none | Play was pressed and the clock is not moving yet; then `null` once it moves. For a spinner |
| `onStall` | `(facts) => void` | none | The clock has stood still for seconds. For a log: the engine is already acting |
| `onUnreadableZone` | `(event) => void` | none | A damaged part of the file is coming (`kind: "held"`), or a seek has left it (`"left"`). Time to prepare your other player |

`probePlaybackPath(options)` takes the same options without `video`, `relay`, `recover`, `allowed`, `fileBps`, `onSource` and `log`, and with
two differences: `onError` is required, and `fluid` appears.

| Option | Type | Default | What it does |
|---|---|---|---|
| `fluid` | `boolean` | `false` | Makes the lighter version possible, before `followLighter` or `FluidSwitch`. `openWithRelay` sets it when `lighter` is there |

## During playback: the `RemuxPlayback` object

| Member | What it is |
|---|---|
| `position` | The film's position in seconds. Read this one, not `video.currentTime`, for your progress bar |
| `seek(seconds)` | Goes to that second. A promise |
| `audioTracks`, `subtitleTracks`, `imageSubtitleTracks` | The tracks: `number`, `codecId`, `language`, `name`, `isDefault`, `isForced`, `channels`; for sound, `delivered: { channels, copied }` says what the viewer really gets |
| `currentAudioTrack`, `currentSubtitleTrack` | The `number` of the chosen track, or `null` |
| `requestAudioTrack(number)` | `"rebuild"`: open again on that track. `"refused"`: explained by `onWarning`. `null`: nothing to do |
| `canCarryAudio(number)` | Whether this browser can play that audio track |
| `canShapeDialogue(number)` | Whether `dialogue` has an effect on that track |
| `selectSubtitleTrack(number \| null)` | Chooses a text track. Immediate |
| `subtitleAt(video.currentTime, track?)` | The line to display, or `null`. `track` reads a second language at the same time |
| `presentationDelay` | The offset between the browser's clock and the file's, in seconds, for a separate subtitle file |
| `openingHold()` | A promise to await before `play()`, or `null` |
| `lost` | `true` when the system has taken the source back: only a new opening helps |
| `diagnostics` | What a technical panel can show, labels in French |
| `destroy()` | Ends the playback. With `openWithRelay`, call `film.stop()` instead |

## Recipes

They follow on from [the complete example](#a-complete-example): `video`, `film`, `playback`, `images` and `line` are the same.

### Change the audio track

```ts
import type { RelayedOptions, RelayedPlayback, RemuxPlayback } from "@lk59/lumen-core";
import { openWithRelay } from "@lk59/lumen-core";

export function changeAudio(options: RelayedOptions, film: RelayedPlayback, playback: RemuxPlayback, number: number): RelayedPlayback {
  if (!playback.canCarryAudio(number)) {
    film.giveUp("audio-unsupported", "track not playable here", number); // goes to `fallback`
    return film;
  }
  if (playback.requestAudioTrack(number) !== "rebuild") return film;
  const startSeconds = playback.position; // before stop()
  const startPaused = options.video.paused;
  film.stop();
  return openWithRelay({ ...options, startSeconds, startPaused, audioTrackNumber: number });
  // then, as for any opening: await playback, openingHold(), and play() unless it was paused
}
```

### Image subtitles

Create one `ImageSubtitles` per film and give the same one to every opening of that film: the viewer's choice is kept.

```ts
import type { ImageSubtitles, RemuxPlayback } from "@lk59/lumen-core";

export function showFirstImageTrack(images: ImageSubtitles, playback: RemuxPlayback) {
  images.select(playback.imageSubtitleTracks[0]?.number ?? null); // null: none
  images.size = 1.2;               // 1 is the size of an ordinary line
  images.delay = 0.5;              // seconds; positive: later
  images.margins = { bottom: 80 }; // pixels taken by your controls; {} when they are hidden
}
```

The video's parent must be positioned (`position: relative`). **Make that parent full screen, not the video**: the pictures are beside it. On an
iPhone, the system's own full-screen player shows only the video, so without them.

### A subtitle file beside the film

```ts
import { ExternalSubtitleTrack, type RemuxPlayback } from "@lk59/lumen-core";

export async function readBeside(url: string, video: HTMLVideoElement, playback: RemuxPlayback, line: HTMLElement) {
  // SRT or WebVTT. `id`: yours, negative, so that it never meets the number of a track of the file.
  const beside = await ExternalSubtitleTrack.load({ id: -1, language: "en", title: null, url });
  video.addEventListener("timeupdate", () => {
    line.textContent = beside.textAt(video.currentTime - playback.presentationDelay) ?? "";
  });
}
```

### A file chosen on the device

```ts
import { openWithRelay } from "@lk59/lumen-core";

export function openLocal(video: HTMLVideoElement, file: File, declined: (code: string) => void) {
  const streamUrl = URL.createObjectURL(file); // URL.revokeObjectURL(streamUrl) after film.stop()
  return openWithRelay({ video, streamUrl, knownSize: file.size, startSeconds: 0, relay: { fallback: ({ code }) => declined(code) } });
}
```

### A lighter version when the connection is slow

One more function in `relay`: see [Relays](RELAYS.md) and [`examples/slow-connection.ts`](../examples/slow-connection.ts).

## Other exports

| Export | What it is for |
|---|---|
| `errorCode(error)` | The stable code of a refusal thrown by `probePlaybackPath`, or by `playback` when there is no `fallback`. [The list](https://github.com/LK59/lumen/blob/main/lumen-core/docs/ENGINE.md#error-codes) |
| `warmPlayerDecoders()` | Downloads the FLAC, AC-3/DTS and TrueHD decoders ahead, while the page is idle |
| `scheduleHeaderWarmup(file, delayMs?)` | Reads the beginning of a file the viewer is looking at, so that it opens faster. `file` is `{ streamUrl, knownSize?, fileVersion?, resumeSeconds? }`. Returns what cancels it |
| `networkUnstable()`, `subscribeNetworkTrouble(listener)` | Whether the engine is struggling with the network, for a message on screen |
| `NetworkUnavailable`, `SessionEnded` | The two error classes; `errorCode` is simpler |
| `takeCopyRefusal(message)`, `noteCopyWorked()` | Only without `openWithRelay`, which calls them: a browser that refuses a copied sound. Also under their old names, `takePceCopyRefusal` and `notePceCopyWorked` |
| `followLighter(playback, options)` | The lighter version for a host that keeps `probePlaybackPath` |
| `FluidSwitch`, `LightUnfit`, `SoundTooHeavy`, `lighterAudioBps`, `lighterMaxWidth`, `diagBegin`, `diagEnd`, `diagLinkMeasure` | The same thing with every setting in your hands |
| `isWebKit()` | Whether the browser is Safari or built like it |
| `traceText()`, `traceRecent(ms)`, `traceElapsed()` | The journal of the last opening, for a bug report |
