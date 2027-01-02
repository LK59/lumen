# The Lumen engine: technical reference

This document describes how `lumen-core` plays a file: what each module does, the rule it follows, the
symptom that produced the rule and the measurement behind it. It is written for someone who wants to
read or change the engine. For how to build and call it, see [`../README.md`](../README.md); for how the
Jellyfin web client hosts it, see [`../../docs/jellyfin-web-bridge.md`](../../docs/jellyfin-web-bridge.md).

The engine comes from [Laterna](https://github.com/LK59/laterna), where it is the player. Dates in this
document (2026-09-21, 19/11/2026) are the days a measurement was taken or a rule was written there. Files
that produced a rule are described by what they contain, not named.

## Contents

- [Engine map](#engine-map)
- [The life of one playback](#the-life-of-one-playback)
- [Scope and context](#scope-and-context)
- [The host contract](#the-host-contract)
- [Path selection](#path-selection)
- [The remux pipeline](#the-remux-pipeline)
  - [MSE delivery](#mse-delivery)
  - [Changing the source while the film plays](#changing-the-source-while-the-film-plays)
  - [Unreadable stretches in a file](#unreadable-stretches-in-a-file)
- [Audio](#audio)
- [Black bars baked into the file](#black-bars-baked-into-the-file)
- [Subtitles in the engine](#subtitles-in-the-engine)
- [Track selection](#track-selection)
- [Seek lifecycle](#seek-lifecycle)
- [Loss and rebuild](#loss-and-rebuild)
- [Known limitations](#known-limitations)
- [File map](#file-map)
- [Where the code comments point](#where-the-code-comments-point)

## Engine map

```mermaid
flowchart TB
    HOST["Host: the Jellyfin web client bridge, or the test page<br/>configureHost: request headers, build, sessionEnded, rangeRefused"] --> PROBE["probePlaybackPath → choosePlaybackPath<br/>remuxPlayback.ts · pathSelector.ts"]
    PROBE -->|"named refusal"| BACK["The host's own player takes over"]
    PROBE -->|"opened Remuxer"| RPB["RemuxPlayback: remuxPlayback.ts<br/>a file in, a playing video element out"]

    subgraph BYTES["Bytes: byteSource.ts"]
        HBS["HttpByteSource<br/>1 MiB chunks · 64 chunks cached · 6 read ahead"]
        NET["The file's URL<br/>HTTP Range, host headers added"]
        OPT["Optional, host-provided: chunks kept on the device, MemoryReserve<br/>not used by the Jellyfin plugin"]
    end
    RPB --> HBS
    HBS --> NET
    OPT -.-> HBS

    subgraph DEMUX["Container: mediaFile.ts, the one door"]
        SNIFF{"Box at offset 0?"}
        MKV["ebml.ts · matroska.ts<br/>header, tracks, Cues"]
        MP4["mp4Demux.ts<br/>moov → the same description"]
        SR["sampleReader.ts · decodeOrder.ts<br/>samples in decode order"]
    end
    HBS --> SNIFF
    SNIFF -->|"EBML"| MKV
    SNIFF -->|"ftyp / moov …"| MP4
    MKV --> SR
    MP4 --> SR

    SR --> RX["Remuxer: remuxer.ts<br/>segments cut on random access points<br/>text subtitle lines collected for every track"]
    RX --> VID["Video: samples copied<br/>H.264 · HEVC · AV1 · VP9 · HDR · Dolby Vision"]
    RX --> AQ{"Audio: deliveredAudio<br/>can it cross MediaSource as-is?"}
    AQ -->|"yes"| ACP["Copied bit for bit"]
    AQ -->|"no"| SWA["softwareAudio.ts: SoftwareAudioTrack<br/>decoded in the tab, see Audio"]
    AQ -->|"nothing carries it"| BACK
    SWA --> AENC["audioTranscode.ts: AudioEncoder<br/>AAC or Opus"]

    VID --> MUX["mp4Muxer.ts · mp4Boxes.ts · mp4SampleEntries.ts<br/>init and media segments, fragmented MP4"]
    ACP --> MUX
    AENC --> MUX
    MUX --> MSE["mseSource.ts · bufferQueue.ts<br/>MediaSource or ManagedMediaSource"]
    BB["bufferBudget.ts · mseBufferPlanner.ts<br/>fill target in bytes, per browser engine"] -.-> MSE
    SEEK["seekLifecycle.ts · seekArrival.ts"] -.-> MSE
    REC["mseRecoveryLadder.ts · mseFrozenClock.ts · playbackGuard.ts<br/>decode error, frozen clock, lost source"] -.-> MSE
    MSE --> EL["video element<br/>hardware decode · native HDR"]
```

No pixel and no copied audio sample passes through JavaScript: the remuxer only rewrites the packaging.
Sound that cannot cross MediaSource is read by the engine's own packet reader, decoded in the tab and
encoded again. A refusal is always a named error, and what happens next is the host's decision. Details:
[Path selection](#path-selection), [The remux pipeline](#the-remux-pipeline), [MSE delivery](#mse-delivery),
[Audio](#audio).

## The life of one playback

```mermaid
sequenceDiagram
    autonumber
    actor V as Viewer
    participant H as Host
    participant E as lumen-core
    participant S as File server
    participant EL as video element

    H->>E: configureHost, once
    V->>H: play
    H->>E: probePlaybackPath, with streamUrl, startSeconds, knownSize, fileVersion
    par both ends of the file
        E->>S: Range, the header
        E->>S: Range, the index
    end
    E->>E: openMediaFile, pick the audio track, choosePlaybackPath
    alt the file is not for this path
        E-->>H: named refusal
        H->>H: its own player takes over
    else a path is found
        E-->>H: PathProbe
        H->>E: probe.start with the video element
        E->>S: Range, from the keyframe before startSeconds
        E->>EL: MediaSource attached, init segment, first media segments
        E-->>H: RemuxPlayback
        H->>E: openingHold, awaited
        H->>EL: play
    end
    loop while playing
        E->>S: Range, chunks read ahead
        E->>EL: segments appended up to the byte budget, old ones evicted
        E-->>H: onWarning, onStall
    end
    opt seek
        V->>H: seek
        H->>E: playback.seek
        E->>S: reads elsewhere abandoned, target chunk warmed
        E->>EL: buffer refilled from the keyframe before the target
    end
    opt audio track change
        V->>H: pick a track
        H->>E: requestAudioTrack
        E-->>H: rebuild
        H->>E: destroy, then probePlaybackPath with audioTrackNumber at the same position
    end
    opt the platform closes the source, or decoding fails
        E-->>H: onError, or playback.lost
        H->>E: destroy, then reopen at the last position
        Note over H: repeated failures: the host's own player takes over
    end
    V->>H: close, or the file ends
    H->>E: destroy
```

The engine holds no session and reports nothing to a server: progress reports, resume positions and the
decision to hand over belong to the host. In the Jellyfin plugin, the bridge reopens a lost playback at
the last position it saw, and hands the film to the web client's regular player at the fourth loss within three minutes.
Details: [The host contract](#the-host-contract), [Seek lifecycle](#seek-lifecycle),
[Loss and rebuild](#loss-and-rebuild).

## Scope and context

`lumen-core` is a playback engine for the browser. It reads a video file as it is, from a URL that honours
`Range`, repackages it into fragmented MP4 for Media Source Extensions, and hands it to a real `<video>`
element. The only thing it ever decodes itself is an audio track the browser cannot take as it is, which is
decoded in WebAssembly and re-encoded on the way (see [Audio](#audio)).

The design goal is the cost model. A server transcode is expensive, starts slowly and degrades the image;
here the file leaves the disk as it is, and the ordinary path costs the server nothing beyond serving bytes.

**The engine is one player, and it is never alone.** It knows nothing about the application that embeds it:
no account, no library, no server API, no user interface. Whatever embeds it is the *host*. Two hosts exist
in this repository: the bridge that plugs the engine into the Jellyfin web client, and the test page in
`test-page/`. The host also owns the other player, the one that takes over when this engine declines a file:
a container it cannot read, a codec the browser refuses, a track nothing here can decode. The engine does
not fall back by itself and has nowhere to fall back to. It refuses, by name, and the host decides what
happens next (see [The host contract](#the-host-contract)).

**The native path is nearly free.** Matroska samples are already exactly what MP4 wants: length-prefixed
HEVC/AVC access units, AC-3/AAC frames as they are. Only the packaging differs. No pixel passes through
JavaScript, and no audio sample does either unless the track has to be re-encoded: the browser decodes in
hardware, composes the image itself, drives its own audio clock, and **displays HDR natively**. Building one
group of pictures takes 15 to 56 ms, against about 2 500 ms to download it (measured in the application the
engine was extracted from).

**What is out of scope.** Sending the picture to a television (AirPlay, Chromecast), offline downloads, the
controls, the resume point, the "next episode" screen and the making of a lighter version for a slow link belong to the
host; the engine only joins the one it is given. A MediaSource stream cannot be sent to a television, so a host that casts does it with its other
player.

**Origin.** The engine comes from a self-hosted streaming application, where it ran as the default player
before being extracted without any change of behaviour; the benches in `benches/` compare its output with
the original's, byte for byte. The dates and measurements quoted in this document were taken there unless a
paragraph says otherwise. The code comments and the trace lines the engine writes are in French, and so are
the refusal strings quoted below: they are reproduced exactly, because log readers match on them. A host decides on the
[code](#error-codes) that comes with each.

---

## The host contract

Everything a host may import is named in `src/index.ts`, and it is small on purpose: the rest of
`src/engine/` may change shape from one version to the next. What the engine asks of its host is in
`src/host.ts`, and nothing else.

### What the host provides: `configureHost`

`configureHost(partial)` is called before a file is opened. It is global, like the trace: one player at a
time in a page. A field that is not named keeps its value, and with nothing configured the engine sends
plain requests with no extra header.

| Field | Type | What it is for |
|---|---|---|
| `build` | `string` (default `"dev"`) | The name of the code that is running. What the engine remembers about a browser (a form of AAC it refused, for instance) is only valid for that code: an update may lift the refusal, and must try again. |
| `requestHeaders` | `() => Record<string, string>`, or `null` | The headers the server requires on every request for the file and for subtitle files; for Jellyfin, `Authorization: MediaBrowser Token="…"`. Called on **every** request, so a renewed token is picked up by the next one. `Range` stays the engine's: its own headers are applied after the host's and cannot be overwritten. A host function that throws does not become the failure: the request leaves without the extra headers and the server answers. |
| `sessionEnded` | `(res: Response) => boolean`, or `null` | Asked on a 401 only: does this response mean access has ended (session expired, token revoked)? True: playback stops without asking again (`SessionEnded`), and sending the viewer to a login screen is the host's job. False or absent: the 401 is a server refusal like any other. May be called several times for one expiry, since each range in flight discovers it. |
| `linkShaper` | `LinkShaper`, or `null` | A throttled link, to measure the player on a slow or cut connection without touching the network. `gate()` throws to fail the request about to leave (a cut); `transfer(bytes, headersAt, signal)` waits for as long as the received body would have taken to arrive, and throws if the cut happened meanwhile. An optional fourth argument, `onBytes(bytes)`, lets it say what has arrived since the last call while it waits. For benches. |
| `rangeRefused` | `(status: number) => void`, or `null` | The server answered a range with something other than the range (a 403, a 500). For the engine this is a failure like a cut: it asks again, then waits for the network to come back. A host with another player at hand may prefer not to wait, because a server that says "no" is not an absent network. It is told here and decides; nothing changes inside the engine. |

The Jellyfin bridge sets `build`, `requestHeaders` (the token read from the web client on each request, never
placed in the URL) and `rangeRefused` (after repeated refusals in close succession it hands the file to the
web client's regular player at once, which can transcode). It sets neither `sessionEnded` nor `linkShaper`.
The test page sets `requestHeaders` only, when a token is given.

### The public API

| Export | Role |
|---|---|
| `configureHost`, `LumenHost`, `LinkShaper` | The table above. |
| `probePlaybackPath(options)` | Opens the URL, reads the header and decides. Resolves with a `PathProbe`, or **rejects with the reason** this path cannot carry the file. |
| `PathProbe` | `start(video)` attaches the pipeline to a `<video>` element and resolves with a `RemuxPlayback`; `discard()` releases the connection, the decoder and the encoder for a caller that asked and then changed its mind; `audioTracks` and `audioTrack` give the file's audio tracks in file order and the one the probe opened on, known before `start`. |
| `RemuxPlayback` | The playing pipeline: `seek(seconds)`, `position`, `audioTracks`, `currentAudioTrack`, `requestAudioTrack(n)`, `canCarryAudio(n)`, `subtitleTracks`, `selectSubtitleTrack(n)`, `subtitleAt(t)`, `openingHold()`, `lost`, `diagnostics`, `destroy()`. |
| `RemuxPlaybackOptions` | `streamUrl` and `startSeconds` are required, with `onError(message, kind?, facts?, code?)` where `kind` is `"network"` or `"playback"` and `code` an `ErrorCode`. Optional: `knownSize` (spares the opening its `HEAD` round trip), `fileVersion` (names the remembered header together with the URL, so a file replaced under the same address is not demuxed with the index of the old one; the bridge passes the media source's ETag), `videoRangeType`, `audioPreferences`, `audioTrackNumber`, `pickAudioTrack`, `onViable`, `startPaused`, `dialogue`, `onWarning`, `onStarting`, `onStall`, `onUnreadableZone`, `disk`, and two that are off unless named: `fluid` (below) and `prepare` (an opening prepared while another player still plays). |
| `PlayerTrack`, `PlayerWarning`, `DialogueMode`, `TrackPreferences` | Types: a track as a menu sees it, a warning as a code and not a sentence (`noIndexSeek`, `noIndexAudio`, `audioTrackRefused`; the host says it in the viewer's language), the dialogue enhancement mode (`"off"`, `"on"`, `"strong"`), the account's track preferences. See [Track selection](#track-selection). |
| `NetworkUnavailable`, `SessionEnded` | The two errors that say nothing about the file. See below. |
| `errorCode(error)`, `ErrorCode` | The stable code of any error the engine rejects with. See [Error codes](#error-codes). |
| `takeCopyRefusal(message?)`, `noteCopyWorked()` | The host's side of one audio rule: a track copied as it is (AAC with a PCE, AC-3, E-AC-3, FLAC) that the browser refuses before the first picture is reopened once, decoded. See [Audio](#audio). `takePceCopyRefusal` and `notePceCopyWorked`, their names before 0.1.25, still work. |
| `ExternalSubtitleTrack`, `ExternalSubtitleSource` | Subtitles in a file beside the film. See [Subtitles in the engine](#subtitles-in-the-engine). |
| `ImageSubtitles`, `ImageSubtitleMargins` | Draws the PGS and VobSub tracks of the file. See [Image subtitles](#image-subtitles). |
| `traceText()`, `traceRecent()`, `traceElapsed()` | The journal of an opening, in memory and bounded: every question put to the browser and its answer. |
| `subscribeNetworkTrouble(listener)`, `networkUnstable()` | The state of the network as the file's requests see it: a range is being retried, or the browser says it is offline. A notification only, so that a frozen picture during retries is not mistaken for slowness. |
| `openWithRelay`, `followLighter`, `PlaybackRelay` | Optional (`src/relay.ts`). An opening that hands over once, with the code, the position and the tracks, and a lighter version from one function of the host instead of a whole `FluidHost`. A layer over `probePlaybackPath` and `FluidSwitch`: it decides nothing itself. See [`RELAYS.md`](RELAYS.md). |
| `FluidSwitch`, `lighterMaxWidth`, `diagBegin` / `diagEnd` / `diagLinkMeasure` | Optional, for a playback opened with `fluid: true`. See [Changing the source while the film plays](#changing-the-source-while-the-film-plays). The host opens a measuring session with `diagBegin`: without one the link is never measured. |
| `warmPlayerDecoders()` | Optional. Downloads ahead of any film, without running them, the WebAssembly decoders a first film would otherwise wait for (libFLAC, and the FFmpeg modules for AC-3/E-AC3/DTS and TrueHD with their worker, about 720 KB gzipped). Not in data-saver mode. A failure costs nothing: playback loads them itself. |
| `scheduleHeaderWarmup(file, delayMs?)` | Optional. Reads a file's header and index before anyone asks to play it. See below. |

Two options exist for hosts whose server names things differently from the file:

- **`pickAudioTrack(tracks)`** is called once, after the header is read, with the audio tracks in file
  order, and returns the track number to open on (or `null` to let the engine choose; `audioTrackNumber`
  wins over it). It is for a host that only knows the wanted track by its rank (Jellyfin: the n-th audio
  stream) and cannot give a number in advance. Without it, a probe opened on the track the engine prefers
  and the opening that followed on the server's: two encoder start-ups for one film whenever the two
  differed (a file whose default track is in one language, an account set to another).
- **`onViable()`** is called once, when the container is read and the browser has accepted the picture and
  the sound as they will be delivered, *before* the remuxer is opened. Opening the remuxer reads the first
  frames and primes an encoder, which is most of a probe's time: 300 ms out of 450 locally, 1.4 s out of
  2.0 s at 40 ms of latency (bench of 24/11/2026). A host that must answer "is this file for you?" quickly
  answers here and lets the probe finish. It is not a promise: the probe can still reject (a decoder that
  does not load, an unreadable first frame), and a host that answered early must know how to go back.

### Three rules

All three are shown in `test-page/index.html` and in `examples/player.ts`, which is the one to copy. What changes from one version
to the next is in [`INTEGRATORS.md`](INTEGRATORS.md).

1. **Seeks go through `playback.seek()`, not `video.currentTime`.** The engine has to move its reader to
   the right place in the file before the element can land anywhere. See [Seek lifecycle](#seek-lifecycle).
2. **`requestAudioTrack(n)` may answer `"rebuild"`.** The host then destroys the playback and reopens at
   the same position with `audioTrackNumber` (and `startPaused` if the film was paused). There is only one
   way to change track: no attempt at switching tracks inside a live buffer ever held. The in-buffer switch
   that existed until 22/09/2026 was slower on all three engines (0.4 to 3.1 s median, with tails of
   several seconds, against 0.05 to 0.35 s for a rebuild) and left a lasting audio/video offset on WebKit.
   The other answers are `"refused"` (a track this path cannot carry, which would otherwise loop: the
   rebuild would reopen on the previous track and the host would ask again; or a file with no index in
   mid-film, said to the viewer by the `noIndexAudio` warning) and `null` (unknown track, already playing,
   playback destroyed). `canCarryAudio(n)` asks the first question before anything is touched, so a host
   can step aside to its other player instead of telling the viewer their language is unavailable.
3. **The page must be a secure context** (`https:` or `localhost`). Without it `AudioEncoder` does not
   exist, and any track that must be re-encoded is refused.

One more, for an opening from the very beginning: the host awaits `playback.openingHold()` (a promise, or
`null` when there is nothing to hold) before calling `video.play()`, so the film starts with its first
picture and not before it.

### A refusal is a named error

`probePlaybackPath` rejects, and `start` may reject too, with an `Error` whose message says why. Three
kinds must be told apart:

- **A refusal about the file.** The message names the codec or the reason (the list is in
  [Path selection](#path-selection)). The host hands the file to its own player. In the Jellyfin plugin
  that is the web client's regular player, which negotiates with the server as usual: direct play where the
  browser can, a transcode where it cannot. The bridge also remembers the verdict for that file, so the
  same question is not paid for twice.
- **`NetworkUnavailable`.** A read failed for want of a network, not for want of sense. Getting this wrong
  is worse than either outcome: handing the file to another player because the Wi-Fi dropped abandons
  hardware decoding for a reason that has nothing to do with it, and hands the file to a player that needs
  the very same network. The path selector therefore lets network failures and abandoned reads through
  untouched instead of turning them into refusals (fault hunt of 22/09/2026: a Wi-Fi cut during the
  opening used to send the film to the server player, and a rebuild for a track change answered "track
  refused").
- **`SessionEnded`.** The host's `sessionEnded` rule said so. Nothing is asked again.

Neither of the last two says anything about the file, and the bridge does not record a verdict for them.
During playback the same distinction arrives through `onError(message, kind)`, with `kind` set to
`"network"` or `"playback"`.

### Error codes

The messages are French sentences, kept to the character because logs are grouped by them. Next to each comes a code that a
program can rely on: a code may be added, never renamed or given another meaning, so keep a default case. For what
`probePlaybackPath` and `start` reject with, it is `errorCode(error)`; during playback, it is the fourth argument of `onError`.
The code says what happened; `kind` and `facts` keep saying what they said.

| Code | What happened | What a host usually does |
|---|---|---|
| `container-unsupported`, `container-invalid`, `no-video` | Not an MKV, WebM, MP4 or MOV this engine reads, a damaged one, or no picture in it | Other player |
| `video-unsupported`, `dolby-vision-unsupported` | This browser does not play this video | Other player |
| `audio-unsupported` | This track can be neither copied nor converted here | Another track, or other player |
| `audio-encoder-missing` | The sound must be converted and the browser has no encoder, often because the page is not on `https:` | Other player |
| `audio-conversion-failed` | The conversion failed: decoder not loaded (security policy), or a stream it rejects | Other player |
| `media-source-missing` | No Media Source in this browser | Other player |
| `media-refused`, `decode-failed` | The browser refused or failed to decode what it said it accepts | Reopen at the same place, then other player |
| `image-not-kept` | The browser accepts the picture without an error and keeps none of it, twice in a row | Other player, with the picture re-encoded: a copy of the same picture would fail there too |
| `source-lost`, `playback-stuck` | The system took the source back, or playback no longer advances | Reopen at the same place |
| `unreadable-zone`, `sound-ends-early`, `no-index` | Reopening would fail again at the same place | Other player |
| `range-unsupported` | The server does not serve byte ranges | Fix the server |
| `file-missing`, `file-changed` | The file is gone, or was replaced during playback | Say so; reopen if it changed |
| `server-refused` | The server answers, and refuses (403, 500…) | Say so, or other player |
| `network` | The network does not answer | Offer to try again |
| `session-ended` | Access has ended | Sign-in page |
| `aborted` | The host cancelled the opening itself | Nothing |
| `unknown` | Nothing more precise is known | Other player, and keep the message |

Whatever throws during the probe, the byte source is closed before the error is re-thrown. Only the header
error used to do that; a path choice that threw, or a file with no picture, left the source and its
read-ahead open for a film nobody was reading any more (same fault hunt).

`start` releases what it built when attaching fails: the instance holds an `AudioDecoder` and an
`AudioEncoder`, of which a browser allows a fixed number at a time, and nothing else ever held a reference
to it. Firefox on Windows reaches this for real: `MediaSource.isTypeSupported` claims a codec that
`addSourceBuffer` then refuses.

### Preparing a file before it is played: `scheduleHeaderWarmup`

`src/support/headerWarmup.ts` reads the header and index of a file while its detail page is on screen, and
leaves them where the opening already looks for them (the header cache, named by the URL and the file
version). It was measured in the original application from 20 to 28/10/2026 over 298 openings: the header
and index (two ranges at the two ends of the file, 1 to 3 MB) cost a median 1.1 s from the network and 6 s
on a slow link, and that much time passes anyway between opening a detail page and pressing play. In this
engine (bench of 24/11/2026) a probe whose header is already known answers without reading a byte, against
130 ms locally and 450 ms at 40 ms of latency.

`scheduleHeaderWarmup({ streamUrl, knownSize, fileVersion, resumeSeconds }, delayMs = 1000)` returns the
function that cancels it. What it holds itself to:

- **a delay first**: a page the viewer only passes through costs nothing;
- **one file at a time**: the next preparation aborts the previous one;
- **cancelled by the caller** when the page closes, changes title, or a film opens (the opening reads the
  header itself);
- never in a hidden page, never in data-saver mode;
- **no read-ahead**: it would download several megabytes for a film that may never be started;
- nothing at all when the file's bytes are already waiting for a reopening (the film has just been closed
  and its page is back), since opening a source would take them only to throw them away.

With `resumeSeconds` above 5 s, the resume zone is read as well: from the group of pictures the position
falls in (its keyframe, which the decoder reads first) to the next keyframe, starting one 1 MiB chunk
earlier because the sound is primed one cluster before the picture, and bounded to 7 chunks so that a very
long group of pictures does not download tens of megabytes from a detail page. On the bench of 24/11/2026
that zone was six chunks for a 6 Mb/s film, asked one after the other by the sound then the picture: 0.9 s
at 40 ms of latency.

The chunks read are kept for the opening for a few minutes, **only when `fileVersion` is given**: without
a version nothing says it will still be the same file, and the bytes die with the source. The preparation
closes its source without taking the single slot that holds a closed film's bytes for its reopening. A
failure costs nothing: the opening reads the header itself, as before.

The same function serves to prepare a next episode: nothing in the engine is specific to a detail page.
The Jellyfin bridge schedules it for the title on screen (not on television clients).

### Opening ahead of time

A probe may be made while the film still plays in another player, for a `start` a few seconds away: the plugin does it when it
takes a film back from the regular player. With `prepare: AbortSignal`, the probe also reads the start of the film at
`startSeconds`: from one chunk before the opening keyframe to the first keyframe past 8 s (`PREPARED_ZONE_S`), 24 MiB at most,
two chunks at a time so the player on screen keeps its share of the link. When the sound is re-encoded, the audio
reader starts just before the opening keyframe, hence from the previous index entry, and reads that whole group of pictures
(20 MB in places on the bench film): it is read ahead too, last, with what is left of the 24 MiB. Not first: priming the
audio encoder needs the opening group, and gives up after 8 s. Readahead stays off until `start`. `readShare()` on
the probe says how much of it is in memory, 0 to 1. Aborting the signal before `start` closes the source at once, requests in
flight included; after `start` it does nothing. Without `prepare` the opening is unchanged, and `readShare()` is 1.

Bench of 2026-12-28, 12.5 Mb/s film on a 30 Mb/s link: about 20 MB lie between the opening keyframe and the first picture,
and an ordinary opening asks for three ahead of time. The picture stood still for 3.5 to 9 s.

### What exists and the Jellyfin plugin does not use

- **`MemoryReserve`** (`src/engine/memoryReserve.ts`) downloads ahead of the film when the link allows,
  beyond what the browser's buffer keeps, and holds it in the byte source's memory where the player finds
  it before the network. It runs beside a playback, from `RemuxPlayback.reserveContext()`. It is not
  exported by `src/index.ts`: a host that wants it imports the module and drives it.
- **The `disk` option** of `RemuxPlaybackOptions` takes a promise of chunks of this file kept on the device
  by the host, for an instant resume. The opening waits for it 150 ms at most (`DISK_WAIT_MS`): slow storage
  must not cost more than the network it is meant to spare.

The Jellyfin bridge uses neither.

---

## Path selection

`src/engine/pathSelector.ts` decides whether the native path can carry the file and **always states its
reasoning**: each question put to the browser and its answer is written to the trace (`traceText()`). There
is no silent downgrade, because a player that drops a level without saying so looks like a player that
works.

| Outcome | Mechanism | When |
|---|---|---|
| **Remux → native `<video>`** | Matroska or MP4 repackaged into fragmented MP4 in the browser, fed to a real `<video>` through MediaSource | The normal path |
| **Refusal → the host's player** | An error naming the codec or the reason, which the host answers by handing the file to its own player | The native path cannot carry it |

There used to be a second local path between the two, **WebCodecs → canvas** (software decode frame by
frame, canvas render, hand-held audio clock, HDR to SDR in a shader). It was removed on 2026-09-24: ten
sessions in three weeks, all of them tests, every one ending in the same server fallback a second later,
and every reason that once led there now handled by the native path. It also forced a distinction every
refusal had to make ("not by this path" or "not by this player"), which is gone with it.

### Every file goes through the same pipeline, MP4 included

An MP4 used to be handed to `<video>` untouched ("direct play"), on the reasoning that it is already the
packaging the remuxer produces. That path was removed on 22/09/2026. A good container does not mean
everything in it plays natively: E-AC3/AC-3 in an MP4 played **silently** on Chrome and Firefox (no error,
so no fallback), a file with several audio and subtitle tracks offered no track menu and ignored the
account's language, embedded subtitles never showed, and an HEVC the browser refused ended on an error
screen instead of the other player. The pipeline does nothing (or almost) when nothing is needed, copied
samples in a new wrapper, and everything it knows how to do when something is: track choice, audio
re-encoding, subtitles, seeking, the kept byte zone, rebuilds. See
[The remux pipeline](#the-remux-pipeline).

`src/engine/mediaFile.ts` is the single entry point (`openMediaFile`, `createSampleReader`). The whole
engine speaks Matroska (`MatroskaFile`, `MatroskaTrack`, codec identifiers such as `V_MPEGH/ISO/HEVC` or
`A_EAC3`), and an MP4 is described in that same form by `src/engine/mp4Demux.ts`, so path choice, tracks,
transcoding, subtitles and seeks are one thing for both. Every caller goes through these two functions so
that one place decides the container and none can forget to: that is how MP4 had ended up read by a path
of its own that knew nothing about tracks or subtitles.

### The container is detected on the file's own bytes

`openMediaFile` reads the first 12 bytes; a first box of type `ftyp`, `moov`, `mdat`, `free`, `skip`,
`wide`, `pnot` or `styp` means ISO BMFF (`isIsoBaseMedia`; an old QuickTime file may start with `wide` or
`mdat` and no `ftyp`). Anything else is parsed as Matroska, WebM included (a subset of it).
It is never decided on what the server calls the file: Jellyfin names a container after the ffmpeg demuxer
that reads it, so an ordinary MP4 comes back as `mov,mp4,m4a,3gp,3g2,mj2`.

**A recorded WebM** (`MediaRecorder`, `ffmpeg -live 1`) has clusters and a segment of unknown size, no duration and no
`Cues`. It plays from its start, but a seek is refused with the `noIndexSeek` warning, as in any file without an index, and
the element's duration is only what has been loaded so far. `ffmpeg -i in.webm -c copy out.webm` writes both.

The answer is remembered per file, like its header (the last 16 files). Recognising an MP4 reads the first
bytes of the file, and after a seek far into the film those bytes are no longer in the cache: a track
change, which reopens the file, then paid a network round trip for an answer already known, 0.4 to 0.7 s on
a slow network, while the header itself was in memory (22/09/2026, the three slow track changes of that
day). `forgetMediaHeader` drops both when the first response of the reopening corrects a stale file size,
which means the file changed under that address.

One repair is made here, once, so that everything reading the track sees the same header: an HEVC track
whose configuration record carries no parameter sets (a file may carry its VPS/SPS/PPS only in the stream)
is completed from the first keyframe, searched in the first 400 samples at most. Without it Safari never
starts: no error, no picture. A file whose header is complete, which is nearly all of them, costs not one
byte more.

### The order of the questions

`probePlaybackPath` (`src/engine/remuxPlayback.ts`) opens the source, reads the header, requires a video
track, asks the browser what it would produce for each audio track that has to be re-encoded
(`primeAudioDelivery`, because the ranking of tracks counts the channels actually delivered), chooses the
audio track to open on (see [Track selection](#track-selection)), and calls `choosePlaybackPath`. Inside
it, the questions are ordered so that nothing is paid for before knowing it will be used:

1. **Can the video be described in an MP4?** HEVC, AVC and AV1 with a readable configuration record, VP9
   with a readable first keyframe (`vp9Config.ts`), and nothing else.
2. **Can the audio be carried at all,** copied or re-encoded? Two distinct refusals so that the log says
   which: a track nothing can decode (MP2: six episodes of one series, found by a library sweep on
   24/09/2026, which no browser announces to WebCodecs), and a decodable track that cannot cross
   MediaSource here.
3. **If the track must be re-encoded, will this browser do the encoding?** Asked before a megabyte and a
   half of decoder is fetched: finding out afterwards would mean paying for the download to learn it. The
   codec retained is traced, not the one preferred: AAC comes first in the list of candidates, but a
   browser that cannot encode it in multichannel leaves with Opus, and a log that announced AAC and ended
   on Opus sent readers looking for a contradiction that did not exist. A plan with fewer channels than the
   source is accepted and traced: two surround channels fewer are better than a film handed to another
   player.
4. **Does the browser accept the two MIME types as they will be delivered?** `MediaSource.isTypeSupported`
   (the managed variant on iPhone), on the video string and on the audio string, which for a re-encoded
   track is not what is in the file. Asked before anything is opened: describing an AC-3 track means
   reading a frame out of the file, and there is no reason to pay for that only to be told the browser
   wanted none of it.
5. **Dolby Vision**, decided here because this is where the browser can be asked, and asked completely
   (picture *and* sound: a browser may accept `dvh1` alone and refuse the pair). Three outcomes and no
   more: Dolby Vision when the track is HEVC, carries its configuration record and the browser accepts the
   codec string; its base layer otherwise; and a refusal when there is no base layer at all, which is the
   case when the host passed `videoRangeType: "DOVI"` (profile 5, whose layer is in IPT-PQ). Every other
   value plays correctly without Dolby Vision, which is what makes a browser's refusal harmless. The answer
   is traced whatever happens.
6. **`onViable()`**: everything that can be asked without opening anything has been asked.
7. **Open the remuxer**, which reads the first frames and may prime a decoder and an encoder. It can still
   refuse, and its message becomes the reason.

### The refusal strings

A refusal from `choosePlaybackPath` reads
`Aucun chemin de lecture disponible pour ce fichier. remux : <reason>`. The wording is the one a refusal
had when no other local path was left, kept so that logs read the same before and after the removal of the
canvas path. The reasons, exactly as the code writes them:

| `<reason>` | Meaning |
|---|---|
| `vidéo <codecId> non remultiplexable` | The video codec has no MP4 description here (MPEG-4 ASP, VC-1, MPEG-2…), or its configuration record is missing or unreadable. |
| `audio <codecId> : aucun décodeur, ni ici ni dans le navigateur` | No decoder is known for this track, here or in a browser (MP2). |
| `audio <codecId> non remultiplexable` | A decodable track that can be neither copied into a MediaSource on this browser nor re-encoded by this engine: a PCM whose channel order is not certain, a Vorbis this browser does not decode. |
| `ce navigateur n'accepte pas <codecId> et ne sait produire aucun codec de remplacement` | The track must be re-encoded and this browser has no usable `AudioEncoder` configuration (or the page is not a secure context). |
| `Ce navigateur ne propose pas MediaSource.` | Neither `MediaSource` nor `ManagedMediaSource`. |
| `Vidéo non prise en charge par ce navigateur : <mime>` | `isTypeSupported` refused the video string (HEVC on a browser without it, for instance). |
| `Audio non pris en charge par ce navigateur : <mime>` | `isTypeSupported` refused the audio string as it would be delivered. |
| `Le Dolby Vision sans couche HDR10 n'a pas de base standard : ce lecteur en rendrait les couleurs fausses.` | Dolby Vision with no standard base layer, which this path would show with wrong colours. |
| (the remuxer's own message) | Opening the remuxer failed for a reason about the file, for instance `Aucune trame audio trouvée pour décrire la piste AC-3.` or `Ce navigateur produit un AAC qu'il n'accepte pas lui-même : <mime>`. |

Some refusals are thrown **before** any path is tried, by reading the header, and reach the host without
the prefix:

| Message | Meaning |
|---|---|
| `MP4 chiffré (encv) : non pris en charge par ce lecteur.` | A track is encrypted: its sample entry is `encv` or `enca`, the names common encryption requires. A leftover `pssh` or `senc` in a decrypted file is not a refusal. |
| `MP4 fragmenté : aucun fragment lisible dans le fichier.` | The header announces fragments and the file has neither a `moof` nor samples of its own. |
| `Ce fichier n'est pas un conteneur Matroska.` | The file is neither ISO BMFF nor Matroska: an `.avi`, an MPEG transport stream. |
| `Segment Matroska introuvable.`, `Aucune piste lisible dans ce fichier.` | A Matroska header with nothing to read. |
| `Ce fichier ne contient aucune piste vidéo.` | No video track. |

In practice the files that end up with the host's player are `.avi` files, whose container is not read and whose
MPEG-4 ASP picture no browser decodes, encrypted MP4s, and the codecs in the first table. A network failure or an abandoned read
during any of these steps is not a refusal and is re-thrown as it is (see
[A refusal is a named error](#a-refusal-is-a-named-error)).

## The remux pipeline

```
byteSource ──▶ ebml/matroska ──▶ SampleReader ───────▶ remuxer ──▶ mseSource ──▶ <video>
 HTTP ranges   │ header, tracks,    raw samples,        fragmented    MediaSource
               │ index              file (decode) order MP4
               └▶ mp4Demux ───────▶ Mp4SampleReader ─┘
                  moov → same        samples in
                  description        decode-time order
```

`src/engine/mediaFile.ts` is the only door: `openMediaFile` reads the header of either container
into the same `MatroskaFile` description (the container is recognised from the file's first twelve
bytes, never from its name), and `createSampleReader` returns the matching reader. Every caller
(remuxer, audio decoders, path selection) goes through it, so none of them knows or cares which
container it reads. `openMediaFile` also completes an HEVC configuration record that carries no
parameter sets (`completeParameterSets`): a file may hold its VPS/SPS/PPS only in the stream, and
Safari then never starts, with no error and no picture. They are taken once from the first
keyframe (at most 400 samples are read to find it) and written into the track description, so
the remuxer and the codec string see the same header. A file whose record is complete, which is
nearly all of them, costs no extra byte.

### `byteSource`: HTTP range reads

Range reads in **1 MiB chunks** (`CHUNK_SIZE`), cached (`MAX_CACHED_CHUNKS`: 64 chunks, about
64 MiB). Elements known to be small (Tracks, Cues, Tags) are read in one request and addressed in
memory by absolute offset (`SlicedSource`), because parsing a container field by field otherwise
means one read per field: 129 000 of them for a film with 15 000 index points. How much that one
request holds comes from the file, so it is capped (`MAX_HELD_WHOLE`, 64 MiB, in `matroska.ts`):
above it the element is parsed field by field from the source, the same result only slower. The
largest of each measured over a library of 10 724 Matroska files: Cues 0.99 MiB, Tracks 0.08 MiB,
Tags 0.01 MiB.

**The bytes `read()` returns are never modified**, by the caller or by the source afterwards: a
read that falls inside one chunk returns a view on it, without a copy, and the samples of a
`SimpleBlock` keep that view until they are sent. A source that reused a buffer (decryption in
place, a recycled buffer) would corrupt samples already queued: it must copy, not the reader.

Everything above the `ByteSource` interface is testable without a network: the demuxers only see
`size` and `read()`, and their tests feed them a `MemoryByteSource`. The network-specific methods
(`warm`, `keep`, `abandon`, `seekSettled`, `holdReadahead`, `whenSizeCorrected`,
`networkSinceSeek`, `networkSilentMs`, `held`) are all optional on the interface.

**Request shape dominates latency, not work.** Measured on a phone: 4.45 s to first frame, 2.6 s of
which is reading the first group of pictures, for 15 to 56 ms of remuxing. The consequences are
all structural:

- **Six-chunk readahead** (`PREFETCH_CHUNKS`), never one. One chunk is a relay rather than a
  pipeline: every megabyte paid for its own round trip before its first byte. It is never
  speculative: the fill loop wants about 30 s of lead, about 20 MB. The one exception is the header
  of an opening at a resume position (`holdReadahead`, 2026-09-29): reading chunk 0 used to fetch
  chunks 1 to 6, the start of the film, which a resume never reads. That was 6 MiB per resume, and
  the only network traffic of a resume whose header, index and resume zone were already on the
  device. The readahead comes back with the first read at the resume position. An opening at the
  start keeps it: those chunks are its first pictures.
- **Chunks of one read are requested together**, so a read straddling four chunks costs one round
  trip rather than four.
- **No round trip before the first range when the size is known.** The host passes the file size
  it already has in the `knownSize` option (`RemuxPlaybackOptions`, `src/engine/remuxPlayback.ts`;
  a Jellyfin host takes it from the media source). `HttpByteSource.open` then skips its `HEAD` and
  starts both ends at once (about 60 ms saved per opening from a distant server, measured
  2026-09-22). With no size, the `HEAD` comes back, then a `bytes=0-0` probe when the `HEAD`
  carries no `Content-Length`. A known size is not trusted: it is checked against the first
  `Content-Range` that arrives (`checkTotal`), before the parser has read a byte, and replaced by
  it if they differ (a file replaced while its description sat in the host's cache), with a trace
  line. Cached chunks the new size makes wrong are dropped, and a chunk requested before the
  correction is served to the read that awaited it but not cached.
- **Both ends of the file are requested at open**, in parallel and without being awaited
  (`warmed`): the header at the start, the index wherever the Cues were written (the very end, for
  a streaming-oriented file). A file whose Cues are at the front leaves the tail chunk unused,
  which costs a megabyte and no time. The parse result is **cached under the file's address and
  its version** (`mediaHeaderKey`: the stream URL plus the `fileVersion` option, which a Jellyfin
  host fills with the media source's `ETag`), so reopening the same file, or rebuilding after the
  platform dropped the source, does not pay for it again, while a file replaced at the same path
  (same URL) is read afresh. Without a version, the URL alone names the entry, and a size
  corrected by the server forgets it (`whenSizeCorrected` → `forgetMediaHeader`). Four parsed
  headers are kept per container type, oldest dropped first, and a remembered header is only
  reused if it still fits inside the size the source reports. The container type of the last
  sixteen files is remembered the same way: recognising an MP4 reads the first twelve bytes, which
  after a distant seek are no longer cached, and a track change (which reopens the file) paid 0.4
  to 0.7 s on a slow network for an answer already known (2026-09-22).
- **`warm(offset)` on seek.** The index knows which cluster a seek lands in several milliseconds
  before the parser asks for its first byte. Without warming, every seek began with a single
  request on an idle link; on a dense 4K file, 4 MB must arrive before the first frame, for about
  12 ms of remux work. Index back-off (below) benefits from the same mechanism, since it targets a
  colder region still. A resume opening does the same as soon as the index is read: the chunks at
  the start position are requested then, instead of at the remuxer's first read, which came 0.7 s
  later at 40 ms of latency with the link idle (bench of 2026-11-24).
- **A seek abandons the reads it no longer needs.** Each chunk has its own abort controller.
  `MseSource.seek` calls `Remuxer.prepareSeek` at request time, before the seek is served; that
  aborts every in-flight chunk outside the target chunk and the six that follow it
  (`ByteSource.abandon`), then warms the target. On a distant server a seek used to wait up to 2 s
  for a read of the position just left, while that position's readahead held the link. Whoever was
  awaiting an aborted read gets `ReadAbandoned` and stands down without repair: the fill loop does
  not count a refused segment or start a recovery, and the audio transcoder does not rebuild its
  encoder (nor does an abandoned read count against its rebuild budget). `Remuxer.seekTo` then
  resets everything, as after any seek. The abandoned chunk's promise is removed from the in-flight
  table at once: left there, it was handed to any later read of that chunk, which received
  `ReadAbandoned` for bytes the player really wanted (2026-09-22: fill loop stopped without a word,
  no sound until the next seek). The delay between two retries yields to the abort as well; it used
  to keep an abandoned chunk alive for up to 1.5 s, and the seek waited with it.
- **Readahead is cut to two chunks until a seek has its first picture** (`SEEK_PREFETCH_CHUNKS`,
  given back by `seekSettled` at the first append, or after `SEEK_FOCUS_MS`, 8 s, at most).
  Measured from a distant server at 75 Mb/s (2026-09-22), with the server's own timing and the
  per-seek network trace: the server spent under 20 ms per range, and 11 to 21 MB crossed the link
  before the first picture of a seek that needed 4 to 6. The six readahead chunks were sharing the
  link with the one the parser was waiting for. Two are enough to keep the link full (a 60 ms
  round trip at 75 Mb/s is half a megabyte in flight). A resume opening gets the same treatment
  (`focusOpening`, 2026-11-24): a resume is a seek made at open, and nothing is aborted there
  since there is no previous position.
- **Every seek traces its network cost** at its first append (`networkSinceSeek`,
  `describeNetwork`): requests, bytes, throughput, shortest and longest first-byte delays, the
  slowest request, what each reader of the file asked for since the seek (the remuxer, and the
  decoder of a re-encoded track, which reads through `readingAs`), the server's own time when a
  response carries a `Server-Timing` header with an `app;dur=` entry (the longest seen; absent
  otherwise), and the protocol of each request, counted (`protocole h2`, or
  `protocoles h2 ×5, http/1.1 ×1` in the trace line). The protocol is read from the latest
  Resource Timing entry for the stream URL (`nextHopProtocol`), since every range shares that URL.
  The browser's buffer stops at a few hundred entries; past it, the value read is that of the
  earliest requests, which for one origin is the same answer. Absent when the browser does not say;
  never thrown.

**What the cache keeps, and what survives a close.**

- **The bytes around the playhead are kept by preference** (`keep`, at most `MAX_KEPT_CHUNKS`,
  24). The cache used to evict oldest-first while the player reads up to thirty seconds ahead, so
  the region a track change re-reads was long gone (9 s measured on a phone over a slow link,
  2026-09-21). Eviction now passes over the kept zone; if everything left is kept, the oldest goes
  anyway, since the memory bound comes before the preference. `keptRangeAt`
  (`src/engine/matroska.ts`) computes the zone from the index; see [Loss and
  rebuild](#loss-and-rebuild).
- **A source closed and reopened on the same URL within 5 s inherits the size, the chunks and the
  kept zone** (`handover`, `HANDOVER_MS`; one entry). A rebuild used to pay a `HEAD` for a size
  already known (a full second on a phone, 2026-09-21) and re-download the bytes around the
  playhead. Short on purpose: a file replaced between two viewings must not inherit the size of
  the old one.
- **A host may prepare a file before it is played** (`src/support/headerWarmup.ts`): header and
  index are read by a source without readahead (`withoutReadahead`), the parsed header goes into
  the header cache, and, when the file version is known, the chunks read are kept for the opening
  that may follow (`closePrepared`: three minutes, two files at most, named by `mediaHeaderKey` so
  a replaced file finds nothing). The first chunk of a file also carries its first pictures, and
  the opening used to ask the network for it a second after having held it.

**Two optional host-provided layers.** Neither is required, and the Jellyfin plugin uses neither.

- **Chunks already on the device** (`DiskChunks`, passed as a promise in the `disk` option of
  `RemuxPlaybackOptions`; the opening waits for it 150 ms at most, `DISK_WAIT_MS`, because slow
  storage must not cost more than the network it spares). A chunk the layer holds is served from
  it before the network; if the device read fails or returns an unexpected length, the network
  answers, and the device never raises an error. The layer is checked against the first network
  response (`verify`, with the total of the `Content-Range` and `Last-Modified`): at any
  mismatch it falls silent for good. In the current code it is only attached when the size is
  known in advance or the source is inherited; the `HEAD` path opens without it.
- **A memory reserve ahead of the readahead** (`MemoryReserve`, `src/engine/memoryReserve.ts`,
  started by the host from `reserveContext()`): chunks downloaded beyond the readahead are held
  apart from the cache (`offerReserve`), so its evictions do not drop them before they serve. A
  chunk read leaves the reserve for the cache; the readahead does not request a chunk the reserve
  holds or has in flight; the source counts the reads waiting on an absent chunk (`readsWaiting`)
  so the reserve holds back while the player waits; and the reserve travels with the handover, so
  a rebuild finds it instead of downloading up to 150 MB again. Memory only, never the device's
  storage: a first version wrote the lead to disk and put close to every byte watched through the
  flash memory, about 12 GB per hour of 4K; it was removed the same day (2026-09-28).

**Retries**: 4 attempts per chunk (`FETCH_ATTEMPTS`), 200 / 600 / 1 500 ms apart, each with a 25 s
deadline (`REQUEST_TIMEOUT_MS`: a socket left hanging by a Wi-Fi to mobile switch never errors on
its own, so without a deadline there was no retry, no error and a frozen picture for ever). 25 s
for one megabyte is 42 kB/s; a remuxed stream needs several hundred to hold, so a slow but real
connection cannot be cut by it. The deadline relies on `AbortSignal.any` (Safari 17.4, Chrome
116); where it is missing the deadline is lost, not the read. An abandoned read is never retried.
When the attempts run out the read fails with `NetworkUnavailable` (`isNetworkFailure`), which the
host receives as a network error rather than a playback one: a file unreachable because there is
no network is not a file the engine cannot play. While a chunk is retrying, the host is told so
(`noteFetchRetrying` / `noteFetchSettled`, `src/support/networkTrouble.ts`).

Further rules:

- **One minute offline per chunk, not per attempt** (`OFFLINE_PATIENCE_MS`, 2026-10-13). While the
  browser says it is offline, a retry waits for `online` instead of spending attempts; when that
  minute runs out still offline, the chunk gives up at once and the read fails with
  `NetworkUnavailable`. The patience used to apply before each of the three retries: three
  minutes of frozen picture on a device really offline. A source closed while waiting stops
  waiting.
- **A silent request is asked again after 5 s** (`SEEK_FIRST_BYTE_MS`), once per chunk: on the
  first attempt while a seek (or a resume opening) waits for its picture, and for 15 s after the
  page returns to the foreground (`WAKE_FIRST_BYTE_WINDOW_MS`, 2026-10-13), requests already in
  flight included. The first case comes from a phone on roaming 5G (2026-09-22): a seek without a
  byte in fifteen seconds, twelve requests still pending at the next seek. The second from a
  screen lock: the connection from before the lock is often dead, and a request posted on it
  waited the full 25 s while the lead ran out (a phone locked two minutes during a pause resumed
  on its 21 s of lead, received nothing for about 13 s, and stalled 5 s). Playback continues on
  its lead meanwhile; on a link that is really slow, this changes nothing. Such a re-request is
  the ordinary relaunch of a seek or a wake-up, not a failed attempt: it is not reported to the
  host as an unstable connection.
- **A body shorter than its `Content-Range` is a failure** (2026-10-13). A cut response that ended
  cleanly used to be handed to the read that awaited it, fewer bytes than asked, which the demuxer
  read as the end of the file. It is now retried like any network failure. Compared with *this*
  response's range, not the size at open: an end chunk cut short by a corrected size is
  legitimately shorter.
- **Three answers are never retried.** A `200` to a range request means the server ignores ranges,
  and asking again would download a 40 GB film four times. A `416` means the range starts past
  the end of the file (a stale size); it used to be taken for a network failure and asked four
  times in 2.3 s (2026-11-18). A `401` the host recognises as an ended session (`sessionEnded`
  hook, see [The host contract](#the-host-contract)) raises `SessionEnded`: treated as an outage,
  it gave endless rebuilds and never the way back to signing in (2026-09-23).
- **A `404` or `410` on every attempt is a missing file**, raised as such: the film deleted while it played used to be a lost
  network, waited for 48 s.
- **A closed source sends nothing.** A read or a readahead arriving after `close` (a fill loop
  finishing its turn, a late `warm`) used to start a request nobody listened to.

The byte source also measures how long the network has delivered nothing while something is being
asked of it (`networkSilentMs`), which bounds an outage in the middle of playback; a paused film, a
full buffer or a read served from memory are not a silence.

The body is read in one piece and counted once arrived: the slow-link measure
(`meterOpeningRequest`, `src/support/slowLink.ts`) counts finished chunks. The streaming reader
(`readCounted`, same file) serves only a playback opened with `fluid: true`, once it has started
(`HttpByteSource.countArrivals`): the bytes returned are the same, but a link that has just dropped is seen in two
seconds instead of the seventeen a 1 MB chunk takes at 0.5 Mb/s (2026-12-28). An opening never uses it.

### `ebml` / `matroska`: header and index

Header, tracks and index only. **Clusters are never walked**: on a 40 GB file that would mean
reading the whole thing, when the index already says where each keyframe lives. The walk of the
Segment stops at the first Cluster; Cues, Tracks or Tags placed after the media are reached
through the SeekHead.

**An index point carries one set of positions per indexed track.** Taking the first one yields the
place where *audio* can resume, almost never a keyframe, so one entry is kept per indexed track
and the track's own position is selected explicitly (`clusterOffsetForTime` and its siblings take
the video track number, and fall back to all entries only when that track has none). Only the
cluster position is used: reading restarts at the cluster and runs forward to the keyframe.

**An index shifted by a few bytes is realigned** (`realignCues`). A header edited after muxing (a
tag added, a title changed) can grow by a few bytes without the index positions following: three
files of a library scan (2026-09-24) had their whole index off by 165 to 182 bytes, so every seek
read at the wrong place, took arbitrary bytes for an element and concluded the file had ended. The
offset is constant, so it is measured once: only when the earliest index point does not fall on the
first cluster, and only kept if a point in the middle of the index then lands on a real cluster.
A healthy file reads nothing more.

**Sizes come from the file, so they are bounded before they are believed.** A damaged header could
otherwise make one read fetch and hold gigabytes, enough for iOS to kill the page:

- an element size past 2^53 is refused as unreadable (`readVarSize`): a JavaScript number no longer
  holds every integer there, and no real file comes near (a 40 GB segment is 2^35);
- a header field larger than 16 MiB (`MAX_METADATA_PAYLOAD`) reads as empty, like an unknown size,
  and keeps its default. A 64 MiB `CodecPrivate` used to be fetched in a single read;
- an index point whose position lies beyond the segment is dropped before the realignment. A seek
  to its instant opened the read outside the file, which the sample reader takes for a normal end:
  the film stopped at the seek with no unreadable stretch and no message. The seek now restarts
  from the point just before;
- a laced block that does not add up is handed back whole (`unlace`): a fixed lacing whose payload
  does not divide evenly used to drop its last bytes and misplace every frame boundary, and an EBML
  lacing whose deltas reached a negative size moved the cursor backwards;
- a block larger than 64 MiB (`MAX_SAMPLE_BYTES`, `src/engine/sampleBounds.ts`) or a cluster whose blocks
  add up to more than 256 MiB (`MAX_CLUSTER_BYTES`) is not read. A cluster is held whole before its first
  sample leaves, so bounding each block alone did not bound the memory. For the remuxer's main reader,
  where the file says film remains, it counts as an unreadable zone; every other reader gets a named
  error (`OversizedSample`). The largest real block measured on 11 642 files is 1.6 MiB.

**Bytes removed from the head of every frame are put back** (`strippedHeader`, the "header removal"
compression that mkvmerge applied by default until 2011). Ignored, it left AC-3 without its sync word,
hence silent, and shifted the first picture length. Only a single such encoding of at most 16 bytes is
undone; the header is put back per frame, so each frame of a laced block gets its own.

**A header with no duration takes it from the track tags** (`DURATION`, the mkvmerge and ffmpeg
convention; the longest one, as ffmpeg does). They are read only in that case, since they often
sit at the end of the file. Without a duration, the progress bar followed what was loaded and no
seek went past the buffer (two files of the same scan).

`SampleReader` (`src/engine/sampleReader.ts`) pulls samples cluster by cluster, in file order, and
nothing is read beyond the cluster being decoded. An unknown-size cluster ends at the next
top-level element: it used to swallow the following cluster as one of its own children, so a file
muxed live (unknown sizes everywhere) played its first cluster and then nothing (2026-09-23). What
the reader does with bytes it cannot parse is described in [Unreadable stretches in a
file](#unreadable-stretches-in-a-file).

A file with no Cues can be played but not seeked, and says so: a seek beyond the first second
(`NO_INDEX_REACH_SECONDS`) is refused with the `noIndexSeek` warning and playback carries on where
it was, rather than restarting from the beginning and reading forward for minutes.

### `mp4Demux`: MP4 input

An MP4 (ISO BMFF: `.mp4`, `.m4v`, `.mov`) is described in **exactly the shape of a parsed
Matroska** (same `MatroskaTrack`s, same codec ids, same configuration records, an index of access
points) so nothing downstream branches on the container. Checked against ffmpeg on synthetic
fixtures: the codec records of an MP4 and of its `ffmpeg -c copy` Matroska twin come out
identical, and every sample's presentation time, size, file offset and sync flag matches
`ffprobe -show_packets`.

The reason an MP4 is not simply handed to `<video>`: the container being right says nothing of
the rest. On the fourteen MP4s of one library, direct play gave an E-AC-3 track silent without a
word on Chrome and Firefox (no error, hence no fallback), a file with eight audio tracks and six
subtitle tracks with no menu, embedded subtitles never shown, and a refused HEVC ending on an
error screen. Since 2026-09-22 an MP4 goes through the same pipeline, which does nothing, or
nearly, when nothing needs doing.

- **`moov` is read whole, `mdat` never.** The top-level boxes are walked by their headers only
  (one 16-byte read each, 64 boxes at most, stopping at the first `moof`), so the index is found
  at the front or behind a multi-gigabyte `mdat` at the end; the source has already requested
  both ends of the file at open. `moov` is one read: 2 to 14 MB on a feature film (it lists every
  sample of every track), the same bytes a `<video>` given the URL would read before its first
  frame.
- **Sample entries → Matroska codec ids**: `avc1`/`avc3`/`dvav`/`dva1` → `V_MPEG4/ISO/AVC`
  (`avcC`), `hvc1`/`hev1`/`dvh1`/`dvhe` → `V_MPEGH/ISO/HEVC` (`hvcC`); a `dvcC` or `dvvC` box
  becomes `dolbyVision`; `av01` → `V_AV1` (`av1C`), `vp09` → `V_VP9` (`vpcC`), `vp08` → `V_VP8`, `mp4v` →
  `V_MPEG4/ISO/ASP`; `mp4a` → `A_AAC` (the AudioSpecificConfig out of `esds`, also looked for
  inside a QuickTime `wave` box) or `A_MPEG/L3`, `.mp3` → `A_MPEG/L3`, `ac-3`/`ec-3` →
  `A_AC3`/`A_EAC3` (no codec private, as in Matroska: the remuxer describes them from a frame),
  `Opus` → `A_OPUS` (`dOps` rewritten as the Ogg `OpusHead` Matroska keeps), `fLaC` → `A_FLAC`
  (`fLaC` + the `dfLa` blocks), `mlpa` → `A_TRUEHD`, `dtsc`/`dtsh`/`dtsl`/`dtse` → `A_DTS`,
  `tx3g` → `S_TEXT/UTF8`. Anything else keeps its four-character code (`V_MP4/encv`,
  `A_MP4/alac`…) so the refusal names it. Colour information (`colr`, `mdcv`, `clli`) and pixel
  aspect ratio (`pasp`) land where Matroska's `Colour` and display size are.
- **Pixels that are not square are said to the browser** (`pixelAspectOf`: a `pasp` box and the `tkhd` width). A 720 × 576 DVD
  shown at 1024 × 576 came out squashed when the stream itself did not carry the ratio. Under 4 % off square it is a rounding;
  a display size in an unknown unit, or of a picture to be cropped, is not used.
- **A cut made without re-encoding** (`-ss … -c copy`) keeps pictures before zero, by more than 0.1 s: refused by name, since a
  fragmented MP4 cannot carry a negative decode time.
- **Channel counts come from the codec records**, not the sample entry: ETSI TS 102 366 fixes
  `channelcount` at 2 in `ac-3`/`ec-3` entries, so a 5.1 is read from `dac3`/`dec3` (including
  the channels a dependent substream adds); AAC from its AudioSpecificConfig, the entry remaining
  the source only where the configuration points elsewhere (channel configuration 0, a PCE) or
  when SBR doubles the output rate; Opus from its header, always at 48 kHz; FLAC from STREAMINFO.
- **Language**: `mdhd`, and `und` is `null`. Not Matroska's "absent means English" rule: here the
  field is always written, and `und` means unknown; ffmpeg (hence a media server built on it)
  reads it the same way, which is what lets an account's language preference find its track. Old
  QuickTime language codes (values under `0x400`) are mapped as ffmpeg names them.
- **Default and enabled.** MP4 has no default flag; the `tkhd` "enabled" flag stands in for it
  (ffmpeg only enables the default track of each type): the first enabled track of each type is
  the default, and for video and audio the first track when none is enabled. It is **not** used as
  `isEnabled`, which would drop every non-default subtitle track from the menu (six out of six on
  one film).
- **Track title**: `udta/name` when present, otherwise the handler name unless it is a muxer's
  signature ("SoundHandler", "GPAC…", "Core Media…").
- **One video track**: the one with the most samples. A single-picture track (a cover stored as a
  track, a JPEG/PNG sample entry), a chapter text track (`tref/chap`, QuickTime `text`), a data or
  timecode track become `other` and are never read.
- **Timestamps** per track timescale: decode times from `stts`, composition offsets from `ctts`
  (signed in both versions), and the edit list applied as ffmpeg applies it: empty edits shift the
  start, the first media edit's `media_time` is subtracted. Microseconds are rounded from absolute
  ticks, so no error accumulates. Presentation times therefore match what ffprobe reports, and the
  audio decoded for re-encoding, whose packets come from this same demuxer
  (`src/engine/audioDemux.ts`), lands on the same instants as the samples copied beside it
  (verified to the microsecond on library files). Only the first media edit is followed; a longer
  list is traced.
- **The sample index** (`stsz`/`stz2`, `stco`/`co64`, `stsc`, `stss`, `stts`, `ctts`) is expanded
  into typed arrays: about 25 bytes per sample, some 20 MB for a three-hour film with three
  quarters of a million samples across its tracks, where one object per sample would cost ten
  times more.
- **Access points** are the video track's sync samples (`buildCues`). A point's position is the
  smallest file offset among the samples (all tracks) decoded from its keyframe on: reading from
  there yields the keyframe *and* the sound around it, which is what a Matroska cluster position
  means, and what the kept byte zone (`keptRangeAt`) and seek warming (`warm`) use.
- **`Mp4SampleReader` yields samples in decode-time order across tracks**, not file order. A
  Matroska stores clusters by time; an MP4 stores chunks however its muxer chose, and nothing
  forces sound to sit near the picture: some files put all the video, then all the audio. Read in
  byte order, such a file would deliver minutes of picture with no sound, and MediaSource plays
  only the intersection of its buffers. On a well-interleaved file the two orders are the same up
  to small back-and-forth inside one cached megabyte. Index positions are therefore keys: each
  maps to the decode time of the keyframe it designates (`Mp4Index.starts`), from which every
  track's cursor is placed.
- **mov_text samples** lose their two-byte length prefix and trailing style boxes; an empty sample
  (the gap between two lines) is empty text, ignored like an empty Matroska block.
- **Its sizes are bounded too**, each with an `Mp4Refusal` before anything is allocated or fetched: a
  `moov` over 64 MiB (`MAX_MOOV_BYTES`), sample tables announcing more than 8 388 608 samples in all
  (`MAX_SAMPLES`; a few forged bytes could ask for four billion), a size table longer than its box, and
  a sample over 64 MiB (`MAX_SAMPLE_BYTES`).

MP4 metadata can detect a truncated sample range. Damage inside a complete `mdat` range is detected
by the decoder.

#### Fragmented MP4 and MOV input

`mp4Demux.ts` reads the track descriptions and any initial sample tables. A top-level `moof` then loads
`fmp4File.ts` on demand: a page that never opens a fragmented file never fetches it. Its reader hands the
same samples to the remuxer and to the audio decoders as the ordinary one. An `mvex` box without any `moof`
is an ordinary MP4, read through its tables.

- **Samples.** Track defaults come from `trex` and `tfhd`, the rest from `trun`, whose data offsets and
  composition offsets are signed (in version 0 too, as for `ctts`). Decode time comes from a 32-bit or 64-bit
  `tfdt`; reading on can do without it. PCM, one sample per frame, is gathered in blocks of a tenth of a
  second. A fragment of a track the header does not describe is stepped over.
- **Index.** A `sidx` that covers the file to its end (nested ones are followed, and a chain up to four
  links), or the `mfra` found from the last 16 bytes, gives the seek points. An index is a help and not the
  file: damaged, or pointing at something other than a keyframe at the time it says, it is left aside and
  the film plays from the start. This is checked on the last video entry of an `mfra`, not on every one.
  Its times are aligned with the first sample actually read, since writers disagree on whether an edit list counts.
  Fragments without `tfdt` get no seek points: a jump there would not know where it is.
- **Without an index**, up to four `moof` boxes are looked at. A film that ends within them is seekable on
  the keyframes found; any other plays from the start, and past the first second a seek reports `noIndexSeek` and
  an audio change `noIndexAudio`.
- **A seek point without a keyframe.** FFmpeg lists every fragment in `mfra`, keyframe or not. The reader steps
  back from `moof` to `moof`, up to 64, before handing over to the remuxer.
- **Interleaving.** Sound may have its own `moof` boxes. The reader reads on until it holds a fragment of every
  audio and video track, and merges them by decode time. When a track comes round again before another has
  appeared, it stops at four fragments. Media stored in longer runs than that comes out unevenly.
- **Edits and random access.** The leading empty edits and first media edit are applied, as for an ordinary
  MP4, and more than 100 ms of pictures before zero is refused. Keyframes come from the sample flags and from
  fragment-local `rap ` and `sync` groups. A fragment that uses a second sample description is refused when it is read.
- **Duration.** The longest of `mvhd`, `mehd`, the `sidx` and the last fragments an `mfra` points to. A
  value the first fragments already exceed is dropped: written with the first fragment, `mvhd` can count
  that one alone. The duration is then unknown, and grows as the film is read.
- **A cut file** plays its complete samples and ends there. The length is the one seen on opening; reopen the
  file to read what was appended since.
- **Requests.** Headers already in memory, or on their way, are read from there. Others are fetched alone, 4 KiB
  at a time, never the megabyte around them, and kept in up to 16 windows and 2 MiB shared by the file's readers.
- **Bounds.** 64 tracks, 128 track fragments per `moof`, 1,000,000 samples announced and 100,000 kept per `moof`, 8 MiB
  per `moof` or index, 400,000 index entries, 32 `sidx` boxes over four levels, 64 top-level boxes between two
  fragments. Each sample stays under the 64 MiB limit.

### `decodeOrder`: reconstructing decode times

HEVC and AVC **reorder**: a B-frame is decoded after the frames it references but shown between
them. Matroska stores only *presentation* time; MP4 requires both, the decode time in the sample
table and the difference as a per-sample composition offset.

The reconstruction (`assignDecodeTimes`) rests on one property: samples are stored in decode
order, and **the set of decode times of a group equals the set of its presentation times,
sorted**. Sorting a group's presentation times and dealing them out in decode order therefore
recovers the timeline exactly, for any reorder depth, without knowing anything about the codec.

**This holds only for a group closed by keyframes**, where reordering cannot cross. `I P B b b`
with presentations `0 4 2 1 3` yields `0 1 2 3 4`; the first three alone sort to `0 2 4` and shift
the P-frame by one frame. Fragment splitting therefore happens **after** this computation, never
before.

Getting this wrong does not crash anything: it produces stutter, or sound drifting away from the
picture, which is why it is a small pure function with its own tests. Three details that are each
invisible at a constant frame rate:

- Decode times are clamped to strictly increase: a file with duplicate or out-of-order timestamps
  would otherwise produce a decode timeline that goes backwards, which no demuxer accepts.
- A group ends one frame after its last decoded picture, and the duration added is that of the
  picture *shown* last, which in a reordered group is not the sample that sits last in the file.
- Video durations are derived from presentation times (`deriveDurations`: Matroska rarely stores
  one for video blocks), as the distance to the next picture shown, not the next decoded; the last
  picture of a group takes the group's median gap rather than zero, which some players render as a
  dropped frame. When at least half the pictures share one instant that median is itself zero, so
  the fallback duration is used instead: no picture leaves with a zero duration.

### `mp4Muxer`: writing the container

`ftyp`/`moov` for the initialization segment, `moof`+`mdat` per fragment. Each segment holds
exactly one track: video and audio go to separate source buffers. Encoding rules that are easy to
get wrong and silent when wrong:

- A `trun` stores **no decode time beyond the first** (written in `tfdt`); the rest are the sum of
  the durations. The duration written is therefore **the gap to the next decode time**, not the
  frame duration. Identical at constant frame rate, invisible until a 23.976 fps file. At a
  fragment boundary the next sample lives in the next fragment, so `mediaSegment` takes its decode
  time as a parameter (`nextDecodeTime`); reading the last sample's own duration there leaves the
  buffered range short of where the next fragment begins.
- The bottom-right corner of the unity matrix is fixed-point **2.30**, not 16.16: 1.0 is
  `0x40000000`.
- The `trun` is **version 1**: composition offsets are signed, because a reordered picture is
  genuinely shown before a picture decoded earlier. The alternative, version 0 and a delayed
  presentation timeline, only works if every track is delayed by the same amount, and getting that
  wrong is a lip-sync error rather than a visible break.
- Durations in `mvhd`, `tkhd` and `mdhd` are zero on purpose: the length is stated once, in
  `mehd` (version 1, so a long film cannot overflow it), and in the MediaSource's own duration.
  Two places claiming durations that disagree is worse than one saying "ask elsewhere".
- `tfhd` sets default-base-is-moof, so a segment is self-contained and can be appended at any
  point in any order.

Track timescale is 1 000 000 (microseconds, Matroska's own precision, so sample times are copied
rather than rescaled); the movie header's own clock is 1 000.

### `remuxer`: segmentation and delivery

Reads samples, computes the timeline per group, splits into fragments, produces segments and
subtitles. Compressed video and copied audio are never touched: the samples inside Matroska are
already what MP4 wants (HEVC and AVC access units prefixed by their length, AC-3 and AAC frames
as they are), so only the wrapper is rebuilt, and decoding stays in the browser's hardware
pipeline.

| Unit | Rule |
|---|---|
| **Segment** | Cut on a random access point, at least 2 s after the previous one (`SEGMENT_US`) |
| **Fragment** | Bounded at **1.2 MB / 60 samples** (CMAF chunks; `FRAGMENT_BYTES`, `FRAGMENT_SAMPLES`), never fewer than one sample |
| **Subtitles** | Lines of **every** text track collected in one pass |

**Why fragments.** A fragment does not have to be a whole keyframe group. Keyframes sit anywhere
from nothing to ten seconds apart, so a group can be eight megabytes of pictures handed over in
one call. Safari answered one of those (nine seconds, 228 samples, 5.5 MB, at 1951 s of a real
file) by closing the MediaSource with "media failed to decode", the same bytes every time.

**Media is delivered as it is read, not when the group is complete.** A frame read later can only
displace a frame already held within the **reorder depth**, a handful of frames; beyond that,
what precedes is settled. The depth is measured on the stream's first group and reused for all
subsequent ones, including after every seek (the measured depth plus a margin of 4 frames,
`reorderLookahead`); before there is anything to measure, a generous estimate (64 frames,
`REORDER_LOOKAHEAD_GUESS`) stands in. In practice a seek delivers 2.1 MB and then about 1 MB per
2.4 s of media, instead of 6.5 MB in one block. Waiting for the group meant waiting for all of
it: five megabytes on an ordinary file, fifteen on files whose keyframes sit twenty-five seconds
apart, against forty milliseconds of actual muxing.

**Each group is anchored on its own earliest presentation**, not on where the previous group's
decode timeline stopped. The keyframe that opens a group is first in decode order, but several
pictures decoded after it are shown before it; anchoring on the keyframe pushed every segment
after the first later by that gap, a fifth of a second on a real 4K file, which is the picture
drifting away from the sound. The anchor is fixed the first time the group is built and kept, so
the timeline cannot move underneath media the browser already holds.

**The presentation delay is measured once and fixed for the stream.** Reordering forces the
player's clock ahead of the file's (a picture cannot be shown before it is decoded). The delay is
taken from the opening group plus three frames of margin (`DELAY_MARGIN_FRAMES`), and audio and
subtitles are moved by the same amount, which is what keeps the picture on the sound. A later
group that reorders more deeply has its offsets clamped (one picture shown a frame early, counted
in `clampedSamples`) rather than widening the delay, which would break the timeline everywhere
before that point. A seek must subtract this delay to go from the player's clock to the file's.

Collecting **all** text tracks in a single pass costs nothing (they cross the reader anyway) and
makes a language change a filter rather than a re-read. A re-read would re-append media the
browser has already played, which it catches up on at speed: a change of subtitles came with a
second of fast-forward. See [Subtitles in the engine](#subtitles-in-the-engine).

The audio probe that describes an AC-3 or E-AC-3 track (their description is in a frame, not in
the header) uses its own reader and throws its samples away; it looks first in the cluster where
playback will start, since a resume at one hour used to read the head of the file for a single
frame (2026-09-23). The audio side of the remuxer (copy or re-encode, laced blocks, sound that
starts after the picture) is described in [Audio](#audio).

#### Random access points are verified, not trusted

Matroska marks a block as a keyframe when it references no other block. An encoder can emit an
intra frame that satisfies this while **frames decoded after it reference frames from before**. On
a real file, 14 of 193 announced keyframes are `TRAIL_R` rather than access points (4 of 21, or 19 %,
in the two minutes around the failure that revealed it). Starting there
produces a decode that cannot complete: ffmpeg reports `Could not find ref with POC -35` and
continues without those frames; Safari answers `media failed to decode` and closes the
MediaSource. Measured on the device: a segment opening at 1944.240 s killed it every time, and one
opening at the genuine CRA a second earlier played through the identical stretch.

The remuxer therefore reads the first slice NAL unit (skipping parameter sets and the prefix SEI)
and accepts only `BLA`, `IDR` or `CRA` (`isRandomAccessPoint` in `src/engine/codecConfig.ts`).
The same check decides where a segment may be cut and which samples are flagged as sync samples
in the `trun`: telling a player that a trailing picture is a sync sample invites it to start
decoding there. When the point the reader finds after a seek is past the target, it **backs up in
the index** (12 s at a time, 3 times at most, bounded at the start of the file; `INDEX_BACKUP_US`,
`MAX_INDEX_BACKUPS`) rather than landing late, up to ten seconds late on such a file. Twelve
seconds is more than the widest gap between genuine access points measured (ten), so one step is
normally enough. Cost: one seek in eighty on the affected file re-reads a few seconds of frames
nobody sees.

**H.264 has two kinds of access point.** An IDR picture is one. So is an intra picture preceded by
a recovery point SEI whose `recovery_frame_cnt` is zero, which is how Blu-ray and broadcast
streams mark their keyframes: one episode had a single IDR in 43 minutes, every other keyframe
being an I picture behind such a SEI (2026-09-24, 26 episodes across two series). Refused, a seek
or a resume read the file to its end looking for an IDR that never came, and playing from the
start never closed its first group, holding the whole episode in memory. Both conditions stay
required: a bare non-IDR I slice is the AVC counterpart of the HEVC `TRAIL_R` keyframes above,
and a recovery point with a non-zero count only promises a correct picture some frames later.
VP9 says it in its first byte. Other codecs (AV1) have nothing to read here, and the container's word stands.

**A Matroska block is not always a picture** (`strayUnits`, `Remuxer.putBack`). A 1987 film in
HEVC with Dolby Vision (2026-09-21) slips, before three of its CRA keyframes, a block holding
VPS/SPS/PPS and a Dolby Vision RPU and **no slice**, timed as a picture, at the instant of a real
one; and the picture just before it is the only one in the stream with no RPU: the muxer cut the
access unit in the wrong place. Handed to Safari as a sample of its own, the block closed the
MediaSource at each of those keyframes; a rebuild *starting* on the keyframe never saw the block,
so each rebuild played until the next one. Glued whole onto the next picture it is still wrong: an
RPU is a suffix unit, and one ahead of a slice is illegal. The access units are therefore put back
together by the rule HEVC itself states (7.4.2.4.4): suffix units (the RPU, suffix SEI, end of
sequence) close the picture before, provided it has not been handed over yet (it virtually never
has, since the last few pictures always wait on the reordering depth); parameter sets and prefix
SEI open the picture after. H.264 has no suffix units that matter here, so everything goes
forward. Three fixes shipped before this one chased what the block *caused* (duplicate instants,
a "wrong" header, a mid-stream init segment) and were reverted once the cause was found; Safari
reads HEVC parameter sets in-band perfectly well (the film played its first 2.5 s on a header that
disagreed with its pictures). When a fix does not hold, the diagnosis was incomplete: list the NAL
units of every block around the failure, and check each picture has exactly one of everything it
should.

**A restart on a CRA keyframe drops the RASL pictures behind it** (`isRaslPicture`, HEVC NAL
types 8 and 9). They follow the CRA in decode order, are shown before it, and reference pictures
from before the keyframe, which a buffer restarted there does not hold. A decoder starting on a
CRA is meant to discard them (HEVC 8.1.3, `NoRaslOutputFlag`); Safari answers "Media failed to
decode" and closes the MediaSource instead. Measured on an episode of a series (2026-09-24, on a
Mac): a full buffer, a recovery from the CRA at 1025.3 s, and two rebuilds on the next CRAs all
died within milliseconds, after which the fallback player took over. Each of those CRAs had two or
three RASL pictures behind it; the CRAs where a seek had just worked had none. The remuxer drops
them only right after the keyframe a seek or a restart lands on, up to the first picture that is
not one, and traces the count. Continuous playback keeps them: their references are there. An IDR
has no RASL pictures, so the test costs nothing and finds nothing.

A seek can also be bounded (`seekTo(seconds, stopAt)`): reading then stops just before the first
access point at or after `stopAt`, and `stoppedShort` tells that end from the end of the file. The
bound is always an access point and never the middle of a group: a group appended halfway over
media already held would remove the rest of it (MSE removes, with an overlapped picture,
everything that depends on it up to the next keyframe) and leave a hole. See [Seek
lifecycle](#seek-lifecycle) and [MSE delivery](#mse-delivery).

### MSE delivery

Four modules, split along the nature of the evidence each one holds:

| File | Subject |
|---|---|
| `src/engine/mseSupport.ts` | What the browser **accepts**: asked, never assumed |
| `src/engine/bufferQueue.ts` | **One operation at a time** per buffer |
| `src/engine/playbackGuard.ts` | **The element's clock**: pause, resume, landing, resumed start |
| `src/engine/mseSource.ts` | **The bytes**: buffers, filling, seeks, recovery |

`mseSupport.ts` picks `ManagedMediaSource` when the browser has one and plain `MediaSource` otherwise
(plain `MediaSource` is absent on iPhone, and the managed one lets the system evict buffered media under
pressure instead of killing the tab), and answers `containerAccepts` and `playabilityOf` with
`isTypeSupported` on that constructor. Whether a codec can go *inside a MediaSource* is not the same
question as whether the browser can decode it at all.

The guard never speaks of bytes; it decides *when* the playhead should move, and the source remains the
only thing that moves media. The source hands it a narrow view of itself (`GuardHost`): three reads
(`destroyed`, `delaySeconds`, `playable`) and two verbs (`seek`, `noteSeekTarget`).

`mseSource.ts` keeps the orchestration (opening, filling, seeks, eviction, the network hold, the
watchdog, teardown) and delegates, synchronously, to pieces that each receive the same kind of narrow
view:

| File | What it holds |
|---|---|
| `src/engine/mseRecoveryLadder.ts` | The recovery ladder (`RecoveryLadder`) |
| `src/engine/mseFrozenClock.ts` | The frozen clock and the opening re-request (`FrozenClockWatch`) |
| `src/engine/mseStartHold.ts` | The start of an opening from zero, held until its first picture (`OpeningStartHold`) |
| `src/engine/mseBufferPlanner.ts` | Fill target and byte budget (`BufferPlanner`) |
| `src/engine/bufferBudget.ts` | Each engine's SourceBuffer ceiling, and the budget derived from it |
| `src/engine/mseZoneHold.ts` | An unreadable zone (`UnreadableZoneHold`) |
| `src/engine/mseLossRecord.ts` | What the record of a loss carries (`LossRecord`) |
| `src/engine/mseTuning.ts` | Every constant, with the reason for its value |
| `src/engine/mseSpans.ts` | Range formatting for the trace |
| `src/engine/mseTypes.ts` | The callbacks and facts promised to the host |

The names the tests read on the instance (`frozenSince`, `frozenNudges`, `targetBuffer`, `sentFragments`
and others) stay there as accessors, and `recover` is still called through `this.` everywhere, because
the tests replace that method on the instance.

**Buffering.**

- MediaSource allows only one operation at a time per buffer; appends, removals and codec changes all go
  through `BufferQueue`. Unserialised call sites produce a fatal `InvalidStateError`, and the things that
  touch a buffer are driven by unrelated events (a seek, a track change, the eviction of played media)
  that can land in the same instant.
  An operation still `updating` after 4 s is **waited for, never skipped**: the queue stays held and is
  looked at again every 4 s (or 250 ms after a timer that fired more than a second late, which means a
  blocked main thread whose `updateend` is right behind it). Only after 30 s is the operation
  `abort()`ed; the `updateend` that the abort produces is awaited (for 1 s at most) so that it cannot
  land on the next operation, and then the operation is rejected. A buffer found free when the timer
  fires is a missed event: the operation is finished. Until 2026-10-15 the 4 s timeout rejected the
  operation and let the next append start on a busy buffer, a certain `InvalidStateError`, and three of
  those in a row ended playback on this path; 4.6 s of main-thread work during an append was enough to
  reproduce it three times out of three.
- A queue is closed when its source is destroyed: what was still waiting resolves without running. A
  seek queues a removal behind the append in flight, and a source destroyed in between used to see that
  removal start on a buffer that was no longer its own (found by a fuzz run on 2026-09-24).
- The fill loop targets **30 s of lead** (`TARGET_BUFFER_SECONDS`), with an **8 s floor**
  (`MIN_BUFFER_SECONDS`) fetched unconditionally. Obeying `ManagedMediaSource.streaming` without that
  floor leaves the buffer empty forever once the system says stop: below 8 s the media is needed to play
  at all, above it the system decides.
- Video is appended **one fragment per call**. The remuxer splits a keyframe group into fragments
  precisely so that a whole group is never handed over at once.
- **Depth is measured on what the element can play**, `video.buffered`, which is the *intersection* of
  the two buffers, in the range that contains the playhead (not the last range: after a seek backwards a
  later range can be left over, and measuring against it would report a deep buffer while the playhead
  sits in front of nothing). Audio after a seek starts a fraction of a second later than video, so the
  video buffer alone is optimistic by exactly that much.
- **Each browser engine caps a SourceBuffer in bytes, and the fill target follows that ceiling**
  (`bufferBudget.ts`, figures read in each engine's own sources on 2026-09-25):

  | Engine | Video buffer | Audio buffer |
  |---|---|---|
  | WebKit on iPhone and iPad | 110,376,422 bytes (about 105 MiB) | 5 % of it (an audio-only buffer) |
  | WebKit on a Mac | 318,767,104 bytes (304 MiB) | 5 % of it |
  | Chromium, desktop | 150 MiB | 12 MiB |
  | Chromium, Android, default tier | 150 MiB | 12 MiB |
  | Chromium, Android, medium tier | 80 MiB | 5 MiB |
  | Chromium, Android, low tier | 30 MiB | 2 MiB |
  | Chromium, Android, very low tier | 15 MiB | 1 MiB |
  | Gecko 130 and later | 150 MiB | 20 MiB |
  | Gecko before 130 | 100 MiB | 20 MiB |
  | Any other engine | unknown: the plain 30 s target, and the browser's own eviction | |

  The WebKit values are `defaultMaximumSourceBufferSize` in `SettingsBaseCocoa.mm`; the 304 MiB quoted
  everywhere "for Safari" is in fact the non-mobile value. An iPad in desktop mode announces itself as a
  Mac and is recognised by its touch screen (`maxTouchPoints > 1`). Chromium's values are per track
  (`demuxer_memory_limit_default.cc`, `demuxer_memory_limit_android.cc`); its desktop "low-end" tier
  exists only behind a command-line flag and is not assumed. On Android the page sees only
  `navigator.deviceMemory`, rounded to a power of two (a 3 GB device reads 2, a 6 GB one reads 4), so
  the lowest tier that value allows is taken: 0.5 or less is very low, 1 or less is low, 4 or less is
  medium, more is default, and an absent value is medium. Too low costs a little lead, too high hands
  eviction back to the browser. Gecko's values (`TrackBuffersManager.cpp`) hold on every platform,
  Android included; video was 100 MiB until Firefox 130.

  The symptom that produced this: the player aimed at 30 s of lead whatever the bitrate and removed
  nothing behind the playhead until the browser refused an append. On an iPad that is too much for 4K: a
  series episode at 27 Mb/s of video fits about 31 s in the ceiling, behind and ahead together. The iPad
  therefore played permanently against the ceiling (its lead topped out at 20 to 22 s), every append
  forced WebKit to evict by itself in the middle of the append, and it is in that regime that media
  already loaded disappeared under a +10 s seek (2026-09-24). WebKit's own eviction removes behind the
  playhead first and then, if that is not enough, *ahead* of it, starting from the end.

  The budget is therefore counted in bytes (`laneBudget`): 85 % of the ceiling is usable (the rest is
  the margin for appends in flight, which the browser counts before accepting them); the lead takes the
  smaller of 30 s, 60 % of the ceiling, and the usable part minus 6 s kept behind, never less than 8 s;
  what stays behind takes the rest, up to 30 s and never less than 1 s. The bitrate is the one actually
  sent, segment by segment (`ByteRate`: the last 12 segments, the mean and the heaviest averaged
  together, because an action scene weighs twice a dialogue), not a file average. The first segment
  after a seek, and the first one re-read after an eviction or a kept network failure, are left out of
  the measure: their bytes cover the whole segment and their duration only part of it, a rate 2.5 to 10
  times too high that could halve the lead on WebKit for a dozen segments. The tighter of the video and
  audio budgets wins (`tightest`).
- **The audio buffer is given 75 % of its ceiling** (`AUDIO_LANE_SHARE`), and the lead is also bounded
  by the room the audio buffer really has (`audioRoom`), given what it still holds behind the playhead.
  On an iPad, on a 4K film (2026-09-30), two five-second stops both followed a +10 s seek: what was
  ahead had just become "behind", the trim waits for the seek to finish, the lead was rebuilt in full at
  once, and WebKit removed the audio from 1559.87 to 1590.37 s with the playhead at 1563.7 s, *under*
  the playhead, while the picture stayed. The element sat in `seeking` for five seconds on a picture
  that was there. What WebKit counts per sample on top of its bytes is not measured, and audio has about
  thirty samples a second of a few kilobytes each: a quarter of the ceiling less costs a little audio
  lead, which is re-read in an instant.
- **What lies behind the playhead is trimmed by the engine** (`trimBehind`, on every fill pass, never
  during a seek) instead of being left to the browser's eviction in the middle of an append. A removal
  is skipped while the buffer's start is within 2 s of the cut (`TRIM_SLACK_SECONDS`), otherwise every
  append would be followed by a removal of a fraction of a second.
- **A removal behind the playhead stops just before the keyframe that opens the playhead's group**
  (`behindLimit`, 0.05 s before it). The MSE specification extends a `remove(0, until)` to the keyframe
  that follows `until`: if the playhead is in the same group of pictures, the whole group goes with it,
  the picture under the playhead included. Measured on 2026-09-25 in Chromium, Firefox and WebKit:
  `buffered` went from 0-30 to 20-30 for a removal up to 11.5 s with the playhead at 16 s. With groups
  of 28 s or 52 s (two films) and a budget of a few seconds behind, every append cut into the current
  group: stops, re-reads, then a jump to the next keyframe. Audio is trimmed to the exact limit, since
  every one of its frames is a keyframe; bounded like video, it kept a whole group behind it (28 s on
  one film) in a ceiling of about 5.5 MB.
- When the browser refuses an append because the buffer is full (`QuotaExceededError`), what is
  **behind** the playhead is evicted, and the refused segment is not lost: the error travels up to the
  fill loop, which resumes from the playhead and asks for it again. Until 2026-09-23 the refused segment
  was dropped and the buffer kept a hole that playback found later, a freeze with no visible cause. At
  the very start of a film there is nothing behind the playhead, so the **target drops** instead, to
  75 % of the lead actually held, floor 8 s, for this file only. A refusal with less than 1 s held is
  not a measure of what the browser can hold and leaves the target alone: taken as one, a refusal at 0 s
  brought the target down to 8 s until the end of the film (Mac, 2026-09-24).
- **What the browser removes by itself is listened to** (`bufferedchange`, ManagedMediaSource only,
  since 2026-09-24). The engine's own removals are counted while they run so that they are not mistaken
  for the system's. A removal ahead of the playhead is re-read at once (`refillEvicted`): the reader is
  sent back to where the media now stops, the group that follows the hole is removed and re-read in one
  piece, and a hole under the playhead becomes an ordinary recovery. Three such re-reads a minute at
  most (`EVICTION_REFILLS_PER_MINUTE`): beyond that, a system short of memory would remove as fast as
  the engine re-reads.
- **Segments that change nothing are a failure, not a reason to read on.** Eight appended segments in a
  row that deepen neither the playable range nor either buffer under the playhead (`FRUITLESS_APPENDS`)
  mean a browser quietly discarding what it is given, and reading the rest of the film to find that out
  is the worst possible answer: the fill loop stops with an error that is counted like a refused append
  (see [Loss and rebuild](#loss-and-rebuild)). Progress is counted buffer by buffer (`laneProgress`), because when the audio track stops
  before the picture (a silent credit roll, a track shorter than the film) the intersection stops
  growing while the picture keeps arriving. Media still short of a seek's target, up to 40 s before it
  (`PRE_ROLL_SECONDS`: three back-ups of twelve seconds when the index lies, plus the group it falls
  in), is not counted either way.
- **The end of the stream is declared through the queues**, after the audio queue is idle: `endOfStream`
  throws if either buffer is busy, and a trim behind the playhead is never awaited. A seek still in
  flight when the end is declared is re-issued in place (`reseekAfterEnd`), only if its target is now in
  the ranges. Some films end with about 30 s of sound and no picture; only an ended MediaSource extends
  the last range of each track to the latest one, and WebKit does not re-examine a seek in flight when
  the ranges change that way (2026-09-28, iPhone: a seek to the last second, asked from the start of the
  film, stayed `seeking` for ever with `readyState` at 4).

**Positioning.** The guard owns every decision about where the playhead sits:

- **Opening away from zero**: the remuxer is sent to the right place immediately, but the playhead
  **waits for media to arrive underneath it** (`pendingStart`, `placePendingStart`). A `currentTime` set
  while only the init segments have been appended is a request WebKit accepts and never honours:
  measured on an iPhone, a film reopened at 23:24 stayed frozen with thirty seconds of media under the
  playhead and not one picture decoded. A seek *during* playback has never had this defect, because the
  media and the decoder already exist. While the opening waits, everything that measures "what is
  ahead" starts from the pending position (`anchor`), not from the playhead still at zero: measured from
  the playhead, the lead was zero segment after segment, the "nothing retained" and "misplaced reader"
  checks both fired, and a resumed film restarted from its beginning two times out of three. A requested
  seek cancels the deferred opening rather than adding to it. A start position is clamped to 2 s before
  the end of the film: a resume point recorded during the end credits used to wait for media that does
  not exist.
- **Landing**: a seek that produces media past its target places the playhead **on that media** rather
  than on emptiness, as a media element does. **Opening a film is one of these**: a file with B-frames
  presents its first frame 210 ms after zero, so starting at 0 s starts on nothing. The licence to move a
  stopped picture this way lasts only while the playhead still stands exactly where the seek put it
  (within 0.05 s): a flag cleared only on arrival once stayed up for the rest of the session, and a pause
  half an hour later was free to step fifteen seconds. Outside a landing, only a gap the size of the
  presentation delay (plus 0.15 s) is stepped over; anything larger is a real hole in the stream.
- **Landing inside the media, not on its edge.** Sitting exactly at a range's first instant leaves the
  seek unresolved on iOS: the element declares itself playing, the playhead is on media, and the clock
  never moves. One frame inside (`LANDING_INSET`, 0.04 s) is imperceptible and unambiguous. See
  [Seek lifecycle](#seek-lifecycle) for `landingFor`.
- **Resumed start**: a pause arriving *before the first frame* of a requested playback is the element
  giving up, not the viewer pausing. When media finally arrives, the playhead is placed on it and
  playback re-requested, twice at most, only while the playhead is still within 1 s of where the film
  opened and within 15 s of the opening. A viewer's pause is respected, and a source opened with
  `startPaused` owes no start at all.
- **Pause/resume**: the position is re-asserted **at the moment of the pause**, which runs the seek
  algorithm and so flushes the audio queue while nothing is visible. iOS otherwise holds about 0.5 s of
  audio ahead of the hardware and reports it all at once on resume. The clock is then watched for 1 s,
  and the position re-asserted only if it has crept by more than 0.25 s, three assertions at most
  including the first: each one is audible on iOS as a tenth of a second replayed, and re-asserting every
  80 ms for as long as the clock crept produced a skipping record. On resume the pause position is
  defended for 1.5 s, against where playback could legitimately have got to plus 1.5 s of tolerance: if
  the media that was there has been reclaimed, it is fetched again. A pause that arrives during a seek,
  or before playback ever began, leaves no anchor: such an anchor once pulled a film resumed at 1049 s
  back to its beginning.
- **The wait shown to the viewer** is reported as a fact (`onStarting`): play has been asked for and no
  picture past that position has been presented yet (`requestVideoFrameCallback`, with the clock as
  fallback). A deliberate step by the source (the opening landing, a frozen-clock nudge) is not playback
  and moves the reference with it (`headPlaced`).

**Recovery.** The watchdog, the frozen clock, the recovery ladder and the loss of the source are
described in [Loss and rebuild](#loss-and-rebuild). What belongs to the reading itself is the network:

- **Network failure with lead** (`keepThroughNetworkFailure`): a read that fails for the network,
  retries included, used to go through a recovery, both buffers cleared. During a server redeployment
  (two or three seconds of refused answers) that was up to thirty seconds of picture thrown away. With
  **5 s or more** of lead, the buffers are kept and the read is retried after 1, 2, 4 then 8 s, from
  where it stopped, and nothing is read in between, since only the retry repositions the file reader.
  Just before the first re-read segment is appended, only what it will replace (its group, from its
  first picture) is removed, so the buffer never holds the same pictures twice, and never anything under
  the playhead: a group starting less than 1 s ahead of it falls back to the ordinary recovery instead
  (long groups, a late retry). Below 5 s of lead, after four tries, or if a seek intervened, the ordinary
  recovery runs (2026-09-24), **until the pipeline has played**.
- **Network failure once the pipeline has played** (`holdThroughOutage`, since 2026-10-15): once
  `playing` has been seen, a network failure never goes through the refused-append ladder. The buffers
  are kept whatever the lead, and the read is retried without a count (1, 2, 4, 8 s, then every 8 s; at
  once on `online`; the watchdog does not recover meanwhile). Before that date each recovery cleared the
  buffers to re-read the same range over the same absent network and restarted the reader's own
  one-minute patience: four minutes and more of frozen picture without a word. The bound is time
  (`watchForOutage`): when the playhead has run out of media (lead under 0.5 s, or `readyState` under
  3), the element is neither paused nor ended, the page is visible, and the source has delivered no
  chunk for **48 s** under a demand, the engine calls `onError(…, "network")` and stops. The silence is
  measured by `HttpByteSource.networkSilentMs`: from the first unanswered request, kept across failed
  reads, reset by any chunk that arrives, by `online` and by a return to the foreground. A slow link
  delivers chunks and is never silent that long (a request under about 40 KB/s is already cut by the
  25 s request timeout). Network back before the bound: a read still waiting resumes at once; after
  failed reads, the next retry re-reads from where it stopped, with no rebuild. Before the first
  `playing`, the opening keeps the earlier path (the kept buffer if there is lead, otherwise the
  refused-append count, which ends in `onError(…, "network")`). With `fluid: true`, a pipeline that has still played nothing 48 s
after its creation falls under the same bound (2026-12-28): a reopening on a link that had dropped stayed frozen for as long as the link did.

### Changing the source while the film plays

A playback opened with `fluid: true` can move from the file to a lighter version of it, and back, without a new player or a new
`MediaSource`. Without the option nothing below exists, and the engine is byte for byte the one described elsewhere.

| Module | Role |
|---|---|
| `fluidPolicy.ts` | when to prepare, switch, hand back, return. Pure: no clock, no network |
| `fluidSwitch.ts` | measures the link, asks the host for the lighter version (`FluidHost.negotiate`), carries the decisions out |
| `lightSession.ts`, `lightSegments.ts` | read the server's fMP4 HLS segments and rewrite each track alone with the engine's muxer; samples are not modified |
| `dualReader.ts` | hands `MseSource` its segments, from the file or from the lighter version (`segmentReader.ts`) |
| `mseJoin.ts` | where the two sources meet |

- **Prepared early, taken late.** The join is at the end of what is loaded: nothing already received is thrown away, and the
  original plays to its last frame. It takes at least twelve seconds of lead to make it in time.
- **The lead is right against the measurement.** Between two chunks the link measures nothing; a lead that stays full cancels
  the preparation, a lead that melts confirms it.
- **An outage prepares too.** Under fifteen seconds of lead with nothing received, the lightest version is asked for without
  waiting to measure, and the read-ahead in flight is dropped. A 25 s outage followed by 3 to 4 Mb/s froze the film for 14 to 27 s;
  now 0 to 3 s.
- **A drop right after the opening does not wait for a lead that never came** (28/12/2026). Four seconds without a byte
  count as silence even then, and an opening or a reopening that has shown nothing for 8 s asks for the lighter version. Once the film is
  nearly stopped (3 s of lead) on a link carrying less than a quarter of the file, the original is suspended, chunk in flight included
  (`FluidPort.suspendOriginal`, `MseSource.holdReading`): that chunk held the link for up to seventeen seconds. It resumes where it was if the
  link recovers.
- **A film opened on a very weak link starts in the lighter version** (28/12/2026). It never started: at 0.5 Mb/s a heavy film had no
  first segment after 48 s, and a change of source was refused until then. It is now allowed as soon as reading has begun
  (`MseSource.opening`): nothing to empty, no head to move, and the presentation delay the file has not given yet is fixed in advance
  (`Remuxer.settleDelay`). A start being held (`openingHold`) is not a pause. When almost nothing has come in 8 s, the lightest step is
  asked for at once, and a version lost to an outage is asked for again at the same step. Before those 8 s, silence proves
  nothing: a server waking up looks the same (`FluidPolicy.led`).
- **One small range at a time until the link has shown something** (`HttpByteSource.openWarily`). A proxy may accept megabytes in
  advance, and nothing the page cancels takes them back out of its queue: the lighter version waited behind six chunks of the file. A
  128 KB range received at 3 Mb/s, counted from the response headers, gives whole chunks back; 8 Mb/s gives the read-ahead back, and so
  does the first picture. The cost is one round trip.
- **What the opening made of the link is forgotten when the film starts** (`FluidPolicy.started`): an opening always measures low, and a
  20 Mb/s film on a 24 Mb/s link went to the lighter version in its third second.
- **Not covered**: a link that collapses a second after a fast opening (the read-ahead is already in the proxy's queue), and an opening
  whose header and index still have to come over such a link, before any switch exists.
- **A short dip does not lower the picture** when the lead covers it: if the link carries the file again before the join, the
  prepared version waits and the original goes on. After a longer dip, the first try at the file comes after 15 s instead of 40.
- **Not without `changeType`** (`buffersChangeType`): `playback.fluid` stays `null` there. The picture froze, then the source was lost
  (WebKit on Linux, 28/12/2026). `ManagedSourceBuffer` is asked first: on iPhone, `SourceBuffer` answers no.
- **A source the reader has adopted is never closed under it**, however late its first segment is.
- **The return is proven first**: eight seconds of the file are read beside the lighter version, and must arrive 1.3 times
  faster than they play. Those bytes are then the first ones played. A return that does not last doubles the next wait.
- **The audio keeps its codec**: copied by the engine, it is asked for as a copy; re-encoded by the engine, it is asked for in AAC.
  WebKit cannot change audio codec inside a buffer: the source has to be rebuilt (`FluidPort.needsRebuild`, `rebuild`), a short visible
  cut taken once the lead is nearly played out (see below). The codec then stays AAC up to the return to the file. When the host says that the
  original sound does not fit (`SoundTooHeavy`), the same version is asked for in AAC at once. A version that will never suit
  this player (`LightUnfit`) is asked for once, not again a minute later.
- **While a lighter version plays, its segments decide.** Two in a row slower than they play, or one awaited for over 6 s (4 when the film is nearly stopped), with less
  than 15 s of lead: a lighter step is prepared, chosen on the last segment (`recentBps`). Going up a step takes 20 s since the last change,
  12 s of lead and a median of three segments (`sustainedBps`) that carries at least 1.5 times more (`nextHeavier`); a relapse within a minute
  doubles the wait, up to ten minutes, until the file itself has played again.
- **Four fixed steps on a very slow link** (`lighter.ts`): 1.5, 1, 0.6 and 0.35 Mb/s, at 720p, 480p, 360p and 240p. A first
  switch asks for half of what the link delivers, never less than 1.5 unless a segment at 1.5 is proven not to arrive in time, or the film is
  nearly stopped on a link measured below 1.2 Mb/s (`firstLighter`); below that, each step must fit in 80 % of the
  measured rate, and the sound becomes stereo AAC at 128, 96 or 64 kb/s (`lighterAudioBps`), what it gives up going to the picture.

- **A rebuild swaps the `MediaSource` under the same element** (`MseSource.reopen`), at the exact position, keeping speed, volume and
  pause. The old source plays until the first segment of the next one is in memory; going back to the file waits for the playhead to
  reach the keyframe already read. Meanwhile `video.currentTime` reads 0 and the element's `abort`, `emptied`, `timeupdate`,
  `durationchange` and `waiting` are kept from the page. **A host reads `playback.position`, never the element's clock**: it stays
  the film's, counts a seek asked for during the cut, and survives a rebuild that fails (reported through `onError`, with `lost` false).
- **What is on screen is not what is loading** (`FluidSwitch.live()`): the join comes several seconds before its picture. `live()` gives the
  version on screen, its real bitrate and size, what the link is carrying, and what comes next. `LinkShaper` throttles both sources.

Measured in Chromium and Firefox behind a throttled link (28/12/2026). WebKit on Linux has neither `changeType` nor the audio
encoder, so nothing here proves Safari: in Lumen the rebuild is covered by unit tests against a simulated element, not by a real one.

### Unreadable stretches in a file

(2026-10-14.) A damaged release can carry blocks of zeros in its clusters; the file that showed it had
16 KiB blocks of them. The Matroska reader used to stay silent: an unreadable header inside a cluster
skipped to the next cluster (the half-zeroed picture before it still reached the browser, which answered
"Media failed to decode"), and an overwritten *cluster* header ended reading as if the file were over:
`endOfStream`, no error, no fallback, a frozen picture that one viewer watched for 198 s. A server-side
transcode crosses such a stretch.

- **Detection is in the parser**, on the remuxer's main reader only (`SampleReader` option
  `unreadable: "throw"`, `src/engine/sampleReader.ts`, `src/engine/ebml.ts`): an element header whose
  first id byte or first size byte has no marker bit (0x00, the only such value), read with a complete
  window, or a block read whole whose track number is in that state, where the file says film remains (a
  declared-size cluster or block group; at cluster level, a cue point at or beyond that byte; without
  cues, a declared-size segment). Short reads, children overrunning their parent, trailing bytes after
  the last cluster and zeros inside a picture's payload are not zones. Every other reader is unchanged.
  Because it is the parser that judges, the rule holds wherever the bytes come from (network, a memory
  reserve, chunks kept on the device): zeros are "valid" data to all of those.
- **Named refusal**: `UnreadableZone` (`src/engine/unreadableZone.ts`), message
  « zone illisible dans le fichier vers 234,9 s (octet 169510505) ». It carries the byte where the header
  was read, the last instant read before the zone, and `safeSeconds`, how far the film read before the
  zone is safe: the start of the cluster whose end may have been touched (the one where the unreadable
  header was found or, for an overwritten cluster header, the cluster before it), since the zeros that
  erased a header may have started inside the picture that precedes it.
- **Never retried, never the end** (`UnreadableZoneHold`, `src/engine/mseZoneHold.ts`): re-reading the
  same place would re-read the same zeros. `MseSource` stops reading, plays what it holds, and tells the
  host at once with `onUnreadableZone({ kind: "held", zone })`, usually thirty seconds before the
  playhead gets there, so that the host can prepare. The notice carries `switchAt`, the end of what is
  safe minus 0.5 s (`ZONE_MARGIN_SECONDS`, so that no touched picture reaches the decoder), never before
  the playhead, and `resumeAfter`, the first video cue point whose cluster starts beyond the zone's
  byte, or null. When the playhead reaches `switchAt`, or at once when there is nothing to play before
  it (an opening, a seek that fell inside), the engine hands over with `onError(message, "playback",
  facts)`, where `facts` holds `unreadableZone: true`, `zoneByte`, `zoneSeconds`, `resumeAt`, `at` and,
  when known, `resumeAfter`. This is never `lost`, and the watchdog never recovers at the end of what is
  safe.
- **Seeks**: a seek between `switchAt` and `resumeAfter` (or anywhere past `switchAt` when no cue point
  follows) hands over at once, at the position it aimed for. Any other seek leaves the zone
  (`onUnreadableZone({ kind: "left", zone, target })`): the reader starts again elsewhere and will find
  the zone again if it comes back.
- **What the host does with it**: the engine only names the zone and the position; crossing it belongs
  to a player that can (the host's own, transcoding on the server). The Jellyfin bridge reads
  `facts.unreadableZone` and hands the film to the web client's regular player at once, without
  reopening: reopening at the same position meets the same bytes. Until 2026-12-04 it took the error for
  an ordinary loss; measured on a file with 256 KiB of zeros, it reopened, met the zone again and stayed
  on a frozen picture, where it now hands over and the regular player plays past the zone
  (`plugin/web/navigateur/zone-illisible.mjs`).

## Audio

The decision is made in `src/engine/remuxer.ts` (`audioDelivery`, `playableAudio`, `deliveredAudio`); the decode and re-encode chain lives in `src/engine/audioTranscode.ts` and the modules it loads.

```mermaid
flowchart TD
  FILE["Matroska or MP4 file<br/>one audio track chosen"] --> DELIV{"remuxer.ts<br/>audioDelivery"}
  DELIV -->|"none"| REFUSE["Refusal reported to the host<br/>playableAudio is false"]
  DELIV -->|"copy"| PROBE["remuxer.ts<br/>probeTrackStart and describeAudio"]
  PROBE -->|"lead gap over 2 s<br/>audioLeadGap.ts"| XCODE
  PROBE -->|"no gap"| ENTRY["mp4SampleEntries.ts<br/>sample entry from the file"]
  DELIV -->|"transcode"| XCODE["audioTranscode.ts<br/>AudioTranscoder.open"]
  XCODE --> SOFT{"softwareAudio.ts<br/>SoftwareAudioTrack.open"}
  SOFT -->|"TrueHD, MLP"| THD["truehd/truehdAudio.ts<br/>own block reader"]
  THD --> THDW["truehd/truehdDecoder.ts<br/>worker running truehdWorker.mjs<br/>truehd-wasm.mjs"]
  SOFT -->|"AAC with a PCE, outside Chromium<br/>or measured order required"| AACW["aac/aacWasmAudio.ts<br/>aac-wasm.mjs on the main thread"]
  SOFT -->|"everything else"| OWN["ownAudio.ts<br/>openOwnAudioTrack"]
  OWN --> DEMUX["audioDemux.ts<br/>packets from the engine's own container reader"]
  DEMUX -->|"AC-3, E-AC-3, DTS"| AC3["truehd/truehdDecoder.ts<br/>second worker instance<br/>ac3dts/ac3dts-wasm.mjs"]
  DEMUX -->|"FLAC"| FLAC["flacHeader.ts streamInfoHeader<br/>then libFLAC"]
  DEMUX -->|"Opus mono or stereo<br/>MP3 · Vorbis<br/>AAC on Chromium"| BROWSER["the browser's AudioDecoder"]
  DEMUX -->|"PCM"| CONV["pcmAudio.ts<br/>a plain conversion"]
  THDW --> PCM["Float32 planes<br/>standard channel order"]
  AACW --> PCM
  AC3 --> PCM
  FLAC --> PCM
  BROWSER --> PCM
  CONV --> PCM
  PCM --> GAP["audioLeadGap.ts<br/>withLeadSilence"]
  GAP --> FOLD["audioTranscode.ts<br/>fold"]
  FOLD --> DIAL["dialogueEnhance.ts<br/>DialogueEnhancer, only when asked"]
  DIAL --> ORDER["audioTranscode.ts<br/>toCodecChannelOrder"]
  ORDER --> ENC["the browser's AudioEncoder<br/>AAC-LC first, Opus second"]
  ENC --> ENTRY2["sample entry built from<br/>what the encoder returned"]
  ENTRY --> MUX["mp4Muxer.ts<br/>initSegment and mediaSegment"]
  ENTRY2 --> MUX
  MUX --> MSE["audio SourceBuffer"]
```

### Delivery

| Case | Treatment |
|---|---|
| The browser accepts the codec in MediaSource | **Copied as-is**, bit-exact |
| It refuses, but the track can be decoded | **Decoded and re-encoded** |
| Neither | Explicit refusal |

The three answers are the type `AudioDelivery` (`"copy" | "transcode" | "none"`) returned by `audioDelivery(track, file?, options?)`. `playableAudio(track)` is `audioDelivery(track) !== "none"`, and it is the same predicate that refuses at runtime: `Remuxer.open` throws `Audio non remultiplexable : <codec id>` for a track it answers false to. `audioDecoderExists` only names the refusal more precisely (the MP2 case: no decoder anywhere) and decides nothing.

Which codecs cross MediaSource is asked of the browser, never answered from a list (`containerAccepts` in `src/engine/mseSupport.ts`, a guarded `isTypeSupported` on `ManagedMediaSource` when it exists, `MediaSource` otherwise). It is not a property of the codec: an iPhone takes AC-3 in a MediaSource and must never pay for a decode, while Chrome ships no Dolby decoder at all and would otherwise be shut out of the hardware path for most of a library. What the code and its measurements record:

| Codec in the file | Copied where | Otherwise |
|---|---|---|
| AAC, standard channel configuration | everywhere | (always copied) |
| AAC whose layout is a PCE | where a real append proved it, or after a lossless rewrite (see "Audio delivery: per track") | decoded and re-encoded |
| AC-3, E-AC-3 | Safari and every iOS browser | decoded and re-encoded (Chrome has no Dolby decoder) |
| FLAC | Chrome, Firefox | decoded by libFLAC and re-encoded (Safari) |
| Opus | Chrome, Edge, Firefox, Android (never WebKit) | mono and stereo decoded and re-encoded; more than two channels refused |
| DTS (core, Express, lossless), TrueHD, MLP | nowhere | decoded and re-encoded |
| MP3 | nowhere (Firefox and Playwright's WebKit would take it, Chromium does not) | decoded by the browser's `AudioDecoder` and re-encoded; refused where that API is missing |
| PCM (integer 16, 24, 32 bits, unsigned 8 bits in Matroska, float), 1, 2, 6 or 8 channels | nowhere | converted (`pcmOpener`) and re-encoded; other channel counts refused, as is a multichannel MP4 or MOV track whose file does not state the standard order |
| Vorbis | nowhere (MediaSource takes it in a WebM only, and this engine writes MP4) | mono and stereo decoded by the browser's `AudioDecoder` and re-encoded, 3.0 and 5.1 too except on WebKit; refused where the browser does not decode it |
| MP2 | nowhere | refused: `playableAudio` is false and the host hands over to its own player |

Copyable codecs are the ones `audioCodecString` can name in an MP4 (`mp4a.40.x`, `flac`, `ac-3`, `ec-3`, `opus`); decodable ones are the set `DECODABLE_HERE` plus the special cases of `transcodableAudio` (Opus up to two channels, AAC whose plan is `decode`, MP3, PCM, Vorbis).

Software decoders: FFmpeg 7.1.6's AC-3, E-AC-3 and DTS decoders compiled to WebAssembly (`src/engine/ac3dts/ac3dts-wasm.mjs`, lazily loaded, wrapped by `ac3dts/ac3dtsCore.ts`), run by the same worker script as the TrueHD module but in a worker instance of its own (one worker per module, `truehd/truehdDecoder.ts`: a film with only AC-3 never loads the TrueHD one); libFLAC (`flacOpener` in `ownAudio.ts`, package `@wasm-audio-decoders/flac`); the browser's own `AudioDecoder` for mono and stereo Opus for an AAC with a PCE on Chromium, for MP3 and for Vorbis. Packets come from the engine's own container reader (`audioDemux.ts`), the one that already serves the picture, so nothing is read twice and there is a single idea of "second 1 234" in the file.

PCM is a byte conversion (`pcmOpener`), and `pcmAudio.ts` holds the rest. Matroska gives a channel count and no layout: 1, 2, 6 and 8 are read in the standard order (compared with ffmpeg sample by sample), 3, 4, 5 and 7 are refused because several layouts share the number. In an MP4 or a MOV (`sowt`, `twos`, `in24`, `in32`, `fl32`, `fl64`, `lpcm`, `ipcm`, `fpcm`), 5.1 and 7.1 are taken only when `chan` or `chnl` states that order. One MP4 sample is one PCM frame there: the table is read by pieces of a tenth of a second (`pcmChunkTable`), otherwise three minutes would exhaust `MAX_SAMPLES`. Whatever the size of the file's blocks, the sound reaches the encoder in blocks of 1024 frames (`pcmBlocks`): a block of several seconds is never held decoded, and WebKit's AAC encoder on Linux dates its frames on the blocks it is given.

MP3 needs two things the other codecs do not, both measured on 2026-12-29 with a beep on a flash in Chromium, Firefox and Playwright's WebKit. No browser removes the silence an MP3 encoder puts before the sound, so a Matroska track's `CodecDelay` is subtracted from its timestamps (`encoderDelayUs` in `audioDemux.ts`; an MP4 says it in its edit list, already followed): without it the sound is 23 ms late at 48 kHz, 25 ms at 44.1. The decoder never receives the negative timestamps this gives, because WebKit on Linux then returns the sound with its pieces out of order (`lift` in `ownAudio.ts`).

Vorbis has its own file, `vorbisAudio.ts`; the common decoder knows nothing about it. Whether the browser decodes it is asked before the tracks are ranked (`askVorbis`, from `primeAudioDelivery`), otherwise an unreadable Vorbis could be chosen over an AAC of the same file. Three things were measured on 2026-12-29. A Vorbis block overlaps the previous one, so the first packet gives no sound: a seek starts 0.2 s earlier (`VORBIS_LEAD_S`), and that first packet carries the time of the second, without which Chromium plays 21 ms early at 48 kHz. Chromium counts samples without reading the packets' times again, so after a hole in the track a new decoder is opened. A 3.0 and a 5.1 come out in the standard order on Chromium 161 and Firefox 162, compared with ffmpeg one tone per channel; Safari was not measured, and they are refused there.

`audioDemux.ts` reproduces, on purpose, the behaviour of the demuxer it replaced so that the delivered sound stayed identical: the starting packet is the last one whose timestamp is at or before the time asked for (the first of the track when asking before it), frames of a laced block are spread over the block's duration, the decoded clock is accumulated over the durations returned and re-aligned only when it drifts by a frame. One thing differs, on purpose: it says that a track is silent instead of reading on for its next packet (`SilenceWatch`). When 5 s of picture (`SILENCE_MARGIN_S`; 45 s, `GIVE_UP_S`, from the start of the file before any packet) go by without one, it returns an empty packet meaning "nothing up to here", and keeps looking as more is asked for. The symptom that asked for it: a seek past the last frame of a dub shorter than the film re-read the whole file (18.9 GB for one film). AC-3, E-AC-3 and DTS packets go to the worker in batches of a quarter of a second (`BATCH_S`): one message per AC-3 frame (32 ms) was thirty round trips per second of sound.

`src/engine/lumenFacts.ts` keeps, for whoever writes a host's diagnostics, which decoder produced the last decoded track (`ffmpeg-7.1.6-eac3`, `flac`, `pcm`, `navigateur`, with the thread `worker` or `principal` and the reason when it is the main thread) and running counters of decoders opened and closed since the page loaded (`lumenDecoderField`): a decoder left open after a seek shows as the open count growing from one film to the next in the same page.

Until 2026-11-19 demuxing and Dolby/DTS decoding were done by a third-party library (its demuxer and its AC-3 and DTS decoder packages). The replacement was proved identical to the sample on 100 library tracks (MKV, MP4, every codec) before that library was removed; `benches/audio-ref-bench.spec.ts` keeps that reference for future changes (packets read and thirty seconds of decoded audio at five points of the film, per track). A worker that dies mid-film, or a decoder that cannot open, surfaces as a named error (`worker AC-3/DTS perdu (…)`) that travels up to the refusal of the path, never an endless silence and never mistaken for a network cut (`tests/lumen-audio-worker-failure.test.ts`); if no worker can be created at all, the module runs on the main thread, a batch at a time.

### The WebAssembly decoders

Three modules are committed as built files next to the code that loads them. They were built from FFmpeg 7.1.6 (the 7.1 branch on purpose) with pinned emscripten; the build scripts are not part of this tree (they are in the Laterna repository, under `tools/truehd-wasm`, `tools/ac3dts-wasm` and `tools/aac-wasm`), so here the modules are binaries to take as they are, identified by size and SHA-256. The version is the one the code states (`ffmpeg-7.1.6-<codec>` in `ownAudio.ts`); the modules themselves carry no version string.

| Module | Decodes | Size | gzip | SHA-256 |
|---|---|---|---|---|
| `src/engine/truehd/truehd-wasm.mjs` | TrueHD, MLP | 465 796 bytes | 194 179 | `891db19006e07680c66ca7f6a0e2e1731c6c74ce961368e5282a02561e7a2636` |
| `src/engine/aac/aac-wasm.mjs` | AAC (FFmpeg's native decoder) | 914 546 bytes | 386 158 | `4985888a16390fe88931968dca363a29e38b0ca0c784b4bd3f3a9273a1f86f7c` |
| `src/engine/ac3dts/ac3dts-wasm.mjs` | AC-3, E-AC-3, DTS | 1 078 992 bytes | 473 847 | `ca12ef7d13c6301282405fc7231350a325f1cacad2c5c3d5450863583f251fc3` |

Each is a single `.mjs` file with its WebAssembly embedded. `build.mjs` copies the three, and `truehdWorker.mjs`, byte for byte and flat into `dist/`, then reads what it emitted: every copied file must have the SHA-256 of its source, and every relative address the bundle names must exist in `dist/`. It also rewrites the main-thread `import()` of the TrueHD and AC-3/DTS modules into the address the worker gets (`oneAddress`, `importServed`): named in both ways, each came out twice of Vite and webpack, 1.5 MB more. The `import()` stays as a second try, behind a condition (`EMITTED`) that Vite, webpack and Next.js resolve at build time and drop, chunk included: esbuild and Rollup do not follow the address, and that chunk is the only decoder they emit. The build fails if a file is named in both ways outside that form, or if the form is missing. The sources keep the plain `import()`, which Node runs in the tests.

**TrueHD is decoded by FFmpeg's own decoder.** Until 2026-09-21 nothing decoded TrueHD in a browser, and a film whose original-language track existed only in TrueHD (35 in the reference library) could not play on this path. The module is wrapped by `truehd/truehdCore.ts` (instantiated once per thread and kept: each decoder opens its own context in it) and read by `truehd/truehdAudio.ts`, which has its own block reader over the same byte cache as the rest of the engine. Things it cost to learn:

- FFmpeg's `mlp_parser` loses sync when started mid-stream (no sound after every seek), so each Matroska block goes to the decoder whole (`decodeBlocks` in `truehdWorker.mjs`).
- The decoder returns nothing before a major sync (at most 88 ms measured on the library, 1/8 s by the standard), so reading starts one second before the time asked for (`PREROLL_US`), and no further back: the index points at video keyframes, sometimes twenty-five seconds earlier, and decoding from there threw away up to twenty-five seconds of TrueHD at every seek. `contiguousAudio` keeps only what starts at the time asked for, and cuts the batch into continuous pieces (2 ms tolerance) so that a refused block in the middle leaves a hole instead of gluing the sound after it to the sound before.
- The track's format comes from the container header, not from a first decode: learning it by decoding the start of the film would cost megabytes of 4K to someone resuming at one hour.
- FFmpeg's TrueHD *encoder* (6.1 to 8.1) writes multichannel streams its own decoder rejects, so only mono and stereo have synthetic fixtures (`tests/fixtures/truehd/generate.sh`, FFmpeg 9.0's encoder); multichannel proof comes from real files.
- emscripten's Node variant imports `module`, which breaks a browser bundle, so the module is built for web and worker only (Node runs it anyway, which is how the tests decode).
- The already-parsed file is passed in (`SoftwareAudioTrack.open(…, file)`): without it the TrueHD reader re-read the header and index of a sixty-gigabyte 4K file at every track change, 4.4 and 5.3 s measured on an iPhone on 2026-09-21.

Compared with ffmpeg channel by channel, the module is within 0.01 dB on every channel.

**Its twin, FFmpeg's native AAC decoder** (`aac/aacCore.ts`, `aac/aacWasmAudio.ts`), decodes an AAC whose layout is a PCE outside Chromium, and any multichannel AAC when a measured channel order is required (dialogue enhancement, a copied track decoded to fill a lead gap). Safari's own `AudioDecoder` (CoreAudio) fails on such a PCE (`InternalAudioDecoderCocoa decoding failed`, an iPhone, 2026-10-10), so it is never used for one. It is a separate module rather than an addition to the TrueHD one, so the measured TrueHD file stayed byte-identical. It runs on the main thread, a quarter-second batch at a time with a real yield between batches (`yieldToBrowser`), and starts reading a tenth of a second early (`PREROLL_US = 100_000`): an AAC frame decodes alone, but the MDCT overlaps the previous frame, so the first frame decoded after a seek is wrong. Its output was compared with `ffmpeg -af astats` channel by channel (the reference PCE file: at most 0.03 dB on six channels).

**The third, FFmpeg's AC-3, E-AC-3 and DTS decoders**, replaced the third-party decoders on 2026-11-19. It exposes the TrueHD module's functions (`_thd_open` takes 0 for AC-3, 1 for E-AC-3, 2 for DTS), so the same worker script runs it, one worker instance per module, and the main thread only when no worker starts. `tests/webcodecs-ac3dts-worker.test.ts` checks the worker against the main thread on synthetic streams; real streams are covered by `benches/audio-ref-bench.spec.ts`.

**Pinned FFmpeg: 7.1.6 since 2026-12-22** (7.1.5 before), for all three modules, taken as built and proved in the application the engine was extracted from. Read in the source diff and checked on the compiled objects: those of the TrueHD, AC-3, E-AC-3 and DTS decoders and of the transforms are byte-identical between the two versions; only shared code moved, on paths these modules do not take. The AAC decoder has one audible change, on damaged streams only: the channels of an element missing from a frame are silent, where 7.1.5 repeated whatever the buffer held (`tests/webcodecs-aac-element.test.ts` fails on the 7.1.5 module). The proof there, without one difference: 225 tracks through `audio-ref-bench`, 684 windows of 60 s on 171 TrueHD and AAC tracks (every TrueHD and every AAC with a PCE of the library), and both modules fed the same packets side by side on 1 021 tracks.

**7.1.5, on 2026-10-14** (7.1.2 before). Read in the source diff (not the Changelog), what changed for this engine: `mlpdec`'s substream masks no longer depend on a layout the caller set (7.1.3). The module sets none, so under 7.1.2 a one-substream **mono or stereo TrueHD decoded to nothing** (every unit refused, no sound, no error); and on the AAC side only error paths (a USAC use-after-free, a frame without a sample rate refused). Not in 7.1.x, deliberately: the PCE height extension and 960-sample HE-AAC of 8.x. The proof of the version change, run in the application the engine was extracted from (SHA-256 of the delivered floats, from 0 s, after two seeks and on a fresh decoder mid-film, 60 s each): all 65 TrueHD tracks of the library (62 Atmos four-substream 7.1, 3 two-substream 5.1) and 45 AAC tracks (13 with a PCE, LC and HE, mono to 7.1, 44.1 and 48 kHz) are **identical to the byte**, 440 windows of 440. The library holds no mono or stereo TrueHD; `tests/webcodecs-truehd.test.ts` decodes synthetic ones to `astats`' levels. Against native FFmpeg 9.0 on the same 10 s, still within 0.01 dB on every channel (four films, 7.1 and 5.1). A version change of FFmpeg therefore means three modules rebuilt, and ships only with the fingerprints compared before and after on every TrueHD and PCE track: every fingerprint that moves is explained against `ffmpeg astats`, or the new files stay out.

**The decoders run in a worker (TrueHD since 2026-11-06, AC-3/E-AC-3/DTS from their first day).** Until then TrueHD ran on the main thread, a quarter-second batch at a time with a yield between batches: a quarter of a second of 7.1 decodes in about 4 ms in Node and about ten on a phone, and a refill of ten seconds was forty short tasks, during the whole film, shared with touch input, the controls and the segment appends. The batch decode itself (`decodeBlocks`) lives in `truehd/truehdWorker.mjs`, plain JavaScript shared by both paths: the main thread imports it (the fallback, and Node for the tests and benches), and the worker runs that very file.

- **How it is loaded.** The page starts the worker from a one-line inline module (a `blob:` URL) that imports the absolute address of the copied `truehdWorker.mjs` (`createHost`, `absoluteHref`); the WebAssembly module's address is sent in the first message (`{ op: "init", wasm }`). Not `new Worker(new URL(...))`: in the originating application, one bundler version copied a TypeScript worker source as-is (a worker that would never have started), and a later one recognised that form, even through a variable, and turned it into a worker of its own, the file recompiled into its chunks and loaded by `importScripts` in a classic worker. It might work; it would not be the file Node proved. The `blob:` form leaves a bundler nothing to recognise. The worker says `listening` before the page talks to it, so no message can precede its `onmessage`. A host page with a Content Security Policy must allow `blob:` workers and WebAssembly compilation (`worker-src 'self' blob:`, `script-src 'self' 'wasm-unsafe-eval'`; without `'self'` in the first, the worker cannot import its script); a `blob:` worker inherits the page's policy. Where it is refused, the fallback below applies.
- **One worker per module and per page**, shared by the open decoders (one per decoded track of a pipeline, one at a time in practice), terminated 10 s (`IDLE_MS`) after the last one closes with nothing pending: a track change or a rebuild closes then reopens and finds it, closing the player returns its memory, and it never accumulates. Messages are handled strictly in order, so a `reset` after a seek lands after the batch already in flight and before the new position's; that stale batch comes back and is dropped by `truehdAudio.ts`'s `generation`.
- **Transfers.** The blocks are views on the byte source's chunks: they are copied end to end into a fresh buffer that is transferred (transferring theirs would detach the engine's cache); the answer's `pcm` and `frames` come back by transfer. The batches, their boundaries and the pieces `contiguousAudio` cuts are the same on both paths.
- **Errors.** A decoder error comes back with its main-thread text (`mémoire épuisée dans le décodeur TrueHD`, `décodeur TrueHD fermé`). A worker that dies rejects everything pending as `worker TrueHD perdu (…)` (or `worker AC-3/DTS perdu (…)`): the pipeline sees an audio error and the transcoder rebuild opens a new one.
- **Fallback.** If the worker cannot be created or does not answer `ready` within 20 s (`READY_TIMEOUT_MS`: CSP, no module workers, module not found), the decoder opens on the main thread exactly as before, and the page remembers it per module (no 20 s retry at each rebuild). Each decoder says where it runs (`thread`: `worker` or `principal`, with `workerRefusal` on the main thread). There the module is imported from the worker's address (`src/support/servedModule.ts`); then, with esbuild or Rollup, from the chunk they made of it; then, if the browser refuses it because the server does not know `.mjs`, its bytes are fetched and imported as JavaScript. In that order, because an application often answers its own page, with a 200, at an address it does not have. If all fail, the first refusal is the one reported.
- **Proof.** In the originating application, the browser's worker file run in a Node `worker_threads` thread (the helper is `tests/helpers/nodeWebWorker.ts` here, which also runs the page's `blob:` bootstrap) gave, on the 59 TrueHD files of the library (68 tracks, 272 windows of 60 s: from 0 s, two seeks, a fresh decoder at 40 %), the same SHA-256 as the main thread for every window. In Chromium 153, Firefox 155 and WebKit 26.6, under a production CSP, the worker as the page starts it decoded the repository's stereo fixture to the same SHA-256 as Node.

`warmPlayerDecoders` (`src/engine/decoderWarmup.ts`, exported by `src/index.ts`) downloads libFLAC, the worker script and the TrueHD and AC-3/E-AC-3/DTS modules ahead of any film, without executing them, so the first file with such a track does not wait for them. Not in data-saver mode; a failure costs nothing.

### The replacement codec is chosen, not assumed

Both halves must hold: the browser must be able to **produce** the codec *and* **take it back** in MediaSource. AAC first (`TARGET_CODEC = "mp4a.40.2"`, AAC-LC), Opus second (`FALLBACK_CODEC`). `chooseTranscodePlan(sampleRate, channels)` asks `AudioEncoder.isConfigSupported` and `containerAccepts` for each candidate and returns a codec *and* a channel count.

- **Firefox does not encode AAC at all**, but encodes Opus in stereo *and* 5.1 and accepts it in MediaSource. Without the Opus fallback every file whose sound has to be re-encoded loses this path there.
- **iOS does not accept Opus** in MediaSource, but encodes AAC in 5.1.
- **The channel count may go down.** Measured on Chrome for Windows: it encodes AAC in 2 and 6 channels, not 8. An E-AC-3 7.1 track (a film whose dub is 7.1 Atmos) had no replacement at all and the path was refused. The plan now tries the source's count, then 6, then 2: going from 7.1 to 5.1 costs two surround channels, the alternative costs the whole path.
- **Never a count without a layout.** Five or seven channels do not say where each rank goes, and an encoder that accepts them orders them its own way. They are raised to the known count above (5 to 6, 7 to 8, `knownLayoutAtLeast`) and go through `fold`'s rule for unknown layouts (see "Channel order").
- **Apple's AAC encoder is never asked for more than six channels** (`appleAacCap`).
- **A plan that fails in use is replaced.** `isConfigSupported` can lie: WebKit on Linux announces AAC 5.1 and answers "Encoding failed" at every rate (2026-12-29). `AudioTranscoder.open` then tries the next plan for real and the page remembers the failure (`failedPlans`), so the next track, a seek or a rebuild does not pay for it again, and `knownTranscodePlan` follows. A second silent encoder (8 s each) ends the attempts. If nothing works, the failures are forgotten and the first plan's error is raised. A multichannel Opus taken as a replacement must describe its layout (mapping family 1), and is never taken on an Apple system, where its channel order has not been measured: WebKit's says family 255, MediaSource accepts it, and only front left and front right are heard. Stereo follows.

The answer is kept (`knownTranscodePlan`) for the places that cannot wait: track ranking is synchronous and breaks ties on the channels *delivered* (`deliveredAudio`), so `primeAudioDelivery` puts the question for every track to be re-encoded before the opening track is chosen. It is the browser's answer kept as given, never guessed; before it has been asked, ranking falls back on source channels. See [track selection](#track-selection).

**Bitrates** are asked per channel, because that is what hearing depends on: a ladder of 96, 64 and 40 kbit/s per channel (`KBITS_PER_CHANNEL`), never below 128 kbit/s in total, then no imposed rate.

| Layout | Rates asked, best first (kbit/s) |
|---|---|
| mono | 128 |
| stereo | 192, 128 |
| 5.1 | 576, 384, 240 |
| 7.1 | 768, 512, 320 |

Generous on purpose, for two reasons. Left to choose, Safari answers a low default with SBR: a different object type, twice the sample rate, and a description that contradicts the `mp4a.40.2` written beside it; asking for enough bits is the polite way to get the plain profile. And quality: until 2026-09-22 this was a single 320 kbit/s for any layout, 40 per channel on a 7.1, a second lossy generation of a 640 kbit/s E-AC-3 or of a lossless TrueHD that a good pair of headphones could tell apart; AAC-LC stops being distinguishable from its source at 80 to 96 per channel. The bits cost nothing on the network: the encoder runs in the page and its output only ever reaches that browser's own buffer. Each rate the browser says it accepts is tried *for real* (`supportedConfigs`, then `primeEncoder`): `isConfigSupported` can say yes to a rate the encoder then refuses, and a desktop Chrome said no at 256 kbit/s and yes with nothing specified. An encoder that does not answer within 8 s (`PRIMING_TIMEOUT_MS`) is not tried at the next rung: eight seconds per rung would be a minute of frozen film.

The description an MP4 needs is not in the file: it is produced by the encoder, once it has encoded something. So a little sound is pushed through at open (primed where playback starts, not at the start of the film: a rebuild at one hour used to read the first seconds of the file first, 0.7 s more on an iPhone for nothing), fed and waited on, never flushed: flushing after a single 512-sample block, over and over, is what a desktop Chrome answered with `Flushing error`. What actually came out is then read back, and the container states that (`codecString`, sample rate, channel count), not what was asked for.

> `decoderConfig.description` is *specified* as the bare AudioSpecificConfig, and Chrome returns it that way. **Safari returns the whole `esds` contents.** Wrapping it a second time yields `mp4a.40.0` (the first five bits read are the `0x03` tag byte) and closes the MediaSource, taking the video buffer with it. The descriptor tree is therefore unwrapped (`extractAudioSpecificConfig`), and what actually came out is read rather than what was asked for. If the browser produces a codec string it does not itself accept in MediaSource, the open fails with `Ce navigateur produit un AAC qu'il n'accepte pas lui-même : <mime>`.

**An Opus track is copied where the browser takes Opus** (since 2026-10-11): Chrome, Edge, Firefox and Android answer yes to `audio/mp4; codecs="opus"`, and the track goes out as an `Opus` sample entry whose `dOps` is the file's own `OpusHead` (channel count, pre-skip, gain, mapping family and table), at 48 kHz. No second lossy generation, and a 3.0 Opus plays on the device. Before that a stereo Opus was decoded and re-encoded to AAC everywhere and a multichannel one could not play on this path. Never on WebKit, even if it answered yes (`opusCopyConsidered` in `src/engine/browserEngine.ts`): it is a precaution, not a capability. Safari refused Opus in MediaSource when the 608 Opus tracks of the reference library were counted (2026-09-21), and nothing has measured an Apple device on a copied Opus since, so an iPhone keeps its old path (mono and stereo decoded and re-encoded to AAC, multichannel refused). An `OpusHead` that cannot be read (`isOpusHead`) keeps the old path too. Block timestamps are copied as they are; Matroska's `CodecDelay` (the pre-skip, 312 samples = 6.5 ms in the files measured) is not subtracted, and the browser discards the pre-skip the `dOps` declares: at most 6.5 ms either way, far inside lip-sync tolerance.

### Channel order: who converts, measured

Every decoder here hands back the **standard (WAVE) order**, L R C LFE Ls Rs (Lrs Rrs): FFmpeg's AC-3, E-AC-3 and DTS (measured against ffmpeg on 2026-09-19 through the previous build of the same decoders, and identical to the sample with the committed module since 2026-11-19), libFLAC (the format defines it), FFmpeg's TrueHD (layout masks 0x60f and 0x63f; mono and stereo, decoded only since FFmpeg 7.1.5, come out as C and L R, levels per rank checked against `astats` on synthetic streams, 2026-10-14). `fold` reads that order. What differs is the **encoder**:

| Encoder | Takes | Verified by |
|---|---|---|
| AAC, Chrome and Edge (desktop) | standard order, converts itself | a viewer's ears on Chrome for Windows (2026-09-19) |
| AAC, Apple: Safari, every iOS browser, **and Chrome on macOS** | **AAC order** (C L R Ls Rs LFE): AudioToolbox is handed a channel *count*, no layout, by WebKit's `AudioEncoderCocoa` and by Chromium's `AudioToolboxAudioEncoder` ("We don't setup the AudioConverter channel layout here") | ears on iPhone: a film with mixed AC-3 and E-AC-3 5.1 tracks (2026-09-07), a 1995 film with a TrueHD 7.1 track (2026-09-21); Chrome on macOS read in its source |
| AAC, Chrome on Android | standard order, probably: MediaCodec without a channel mask; Android's software AAC encoder is set to WAVE order | read, not measured |
| AAC, Apple, 8 channels | never asked: folded to 5.1 first (`appleAacCap`). AAC has no true back-surround 7.1 (its configuration 7 is a "front wide" 7.1) | not applicable |
| Opus, Firefox | standard order, converts itself (libopus) | tagged tones per channel encoded in Firefox, decoded by ffmpeg, 5.1 and 7.1 (2026-09-21) |
| Opus, Chrome and Safari | stereo only | refused beyond two channels |
| Opus **copied** (Chrome, Edge, Firefox) | nothing to order: the browser's own Opus decoder reads the file's channel mapping | a series episode with an Opus 3.0 track, decoded by ffmpeg from the copied fMP4: identical to the source, sample for sample (2026-10-11) |

The table lives in `APPLE_AAC_ORDER` and `orderFor` (`src/engine/audioTranscode.ts`), keyed on `appleAudioToolbox()` (`src/engine/browserEngine.ts`): the *system*, not the browser. It is the platform encoder that decides, and Chrome on a Mac uses the same one as Safari. The permutation holds two entries, three channels (`[2, 0, 1]`) and six (`[2, 0, 1, 4, 5, 3]`); everywhere else `toCodecChannelOrder` returns the planes untouched. An unknown order left as it is is a bet, an invented order is a fault.

**How both halves were learned, by ear.** An `AudioData` is in the standard channel order: Chrome's encoder converts, Apple's does not. A first table permuted the planes into the AAC *bitstream* order (centre first, LFE last) before `AudioEncoder`. It was written from the format's specification, which was right about the format and wrong about the interface: an encoder is not handed a bitstream but an `AudioData`. On 2026-09-07 a film on an **iPhone** had the voices on the right, and the permutation fixed it. On 2026-09-19 a viewer on **Chrome for Windows** had the whole dialogue in one ear, because the permutation was then applied everywhere: on a converting encoder it applies the mapping twice. It was removed, on the strength of a measurement of the *decoder* (plane by plane on twenty seconds of dialogue, identical to ffmpeg's WAVE order to two decimals: -29.13, -30.12, **-23.11**, -40.64, -33.90, -34.05 dB against -29.12 (L), -30.11 (R), -23.10 (C), -40.63 (LFE), -33.89 (Ls), -34.05 (Rs)), with the belief that an iPhone never took this path, which is false for DTS, TrueHD, FLAC and any mixed file. On 2026-09-21 a 1995 film with a TrueHD 7.1 track on an iPhone had the voices louder on the right. Both measurements were true, each on its browser: the 2026-09-19 fix measured the decoder and concluded about the encoders. The first table held for nine days. Firefox's Opus was the same story: the Vorbis-order permutation it had been given put the centre on the right and the LFE in a surround. Do not settle this again without a measurement, or an ear, on each browser.

**Not measured, and where to look first if a viewer reports voices on one side:**
- AAC from **Chrome on Android**: read in Chromium and Android, not heard.
- Multichannel **Opus decoded by Apple**: why only mono and stereo Opus are transcoded on Safari.

Library census (30 110 audio tracks, 2026-09-21): 99.5 % mono, stereo, 5.1 or 7.1. The rest, Opus 3.0 (76, series), AC-3 3.0 (8), DTS 6.1 (5), E-AC-3 5.0 (2), AC-3 4.1 (2), go through `fold`'s rule for layouts it cannot name. The count does not name the layout: five channels is a 5.0 (L R C Ls Rs) in one film and a 4.1 (L R C LFE Cs) in another; seven is a 6.1 whose rank 4 is a back centre where the model expects a left surround; and a decoder returns the count, never the layout. The known counts are 1, 2, 3, 6 and 8 (`KNOWN_LAYOUTS`; three is in because the first three ranks are the same everywhere). For any other, keep L R C and drop the rest (`frontOnly`) rather than guess: losing the surround of a handful of tracks is better than moving it on all of them. The rule holds even when the count does not change, and an encoder is never asked for five or seven channels: they go out as six or eight (`knownLayoutAtLeast`), L R C in place and the rest silent. Firefox's Opus encoder accepts five channels and read a 4.1 as a 5.0, the LFE in the left surround (2026-09-24).

What `fold` does for known layouts:

- **8 to 6**: the two backs are folded onto the surrounds at 1/√2 each (`HALF_POWER`, the coefficient that preserves power when adding two decorrelated sources; adding amplitudes would clip).
- **To 2**: the ITU-R BS.775 matrix that hardware decoders apply. Centre and surround enter each side at -3 dB, the backs of a 7.1 at 0.5, and the LFE is left out rather than summed. Sums are done in double precision and stored in single: summing plane by plane rounded at each step and drifted 8·10⁻⁵ from the exact result.
- **Upwards** (per-file unification only): missing channels are added silent, in place. A mono is the exception, and an audible one: completed like the others, its single plane became the front *left* channel only, and the browser's own stereo fold of that 5.1 gave a whole film in one ear. A mono is copied into both front channels (a phantom centre), which is what every decoder does.

How it was measured, to do it again: encode one sine per channel at distinct frequencies with the browser's own `AudioEncoder`, wrap the packets in a container ffmpeg reads, decode with ffmpeg, and read the dominant frequency of each output channel. A browser's own decoder cannot settle it: it may mirror its encoder's convention and hide it.

> Expected side effect: once the LFE is correctly labelled, the standard stereo fold **excludes** it. Before the fix it was taken for a surround channel and mixed in, so the sound is quieter afterwards. That is the correct behaviour, not a regression.

### Audio delivery: per track, and every track change rebuilds

**Default since 2026-09-21 (`DEFAULT_PER_TRACK = true` in `src/engine/remuxer.ts`).** Each track is delivered in its best form: a Dolby track the browser takes is copied untouched; TrueHD, DTS and anything else it refuses is re-encoded.

**AAC whose layout is a PCE** (`channelConfiguration` 0, the layout described by a Program Config Element) goes through `aacPlan` (`src/engine/aacConfig.ts`), the single decision the remuxer, the transcoder, the software decoder and track ranking all read. Original symptom: a film on a Fire TV (2026-10-10) whose two AAC-LC six-channel tracks carry a PCE. `isTypeSupported('audio/mp4; codecs="mp4a.40.2"')` says nothing about a PCE: Chromium answers yes and then refuses the init segment, and the MediaSource goes to `ended` without a sound. The plan, in order:

1. **`copy`** when the configuration is standard (nearly every file), unreadable (the previous behaviour: nothing allows a refusal), or when the browser is known to take a PCE as-is.
2. **`rewrite`** when the PCE's elements match a standard configuration in order (`rewriteToStandard`): the configuration is rewritten without its PCE and the frames are copied losslessly.
3. **`decode`** otherwise, and put in standard order: every channel, through a matrix that places each where it belongs (`standardMatrix`, ITU-R BS.775 gains), when the decoder's output order for that PCE shape was **measured** (`MEASURED_DECODED_ORDERS`); L R C when it was not.

Two shapes are measured. `PM/M/P/0` (front [pair, mono], side [mono], back [pair], no LFE element) is, byte for byte, what FFmpeg's AAC encoder writes for an ordinary 5.1 when it goes through a PCE (`-aac_pce 1`); the "side mono" carries the LFE (over the whole reference film that channel sits entirely below 200 Hz), and FFmpeg and the `AudioDecoder` of Chromium, Firefox and WebKitGTK all return L R C LFE Ls Rs for it (-68.0, -56.7, -38.6, -128.4, -63.2, -65.4 dB on 20 s of the real frames, dialogue at rank three, LFE at rank four; tagged tones come back at the same ranks as a standard 5.1). So that film is delivered as a full 5.1, not a 3.0. `MP/-/PP/1` (front [mono, pair], back [pair, pair], one LFE) is the English 7.1 track of six films, which came out as L R C on Chromium: measured on 2026-10-11, the WebAssembly FFmpeg returns FFmpeg's 7.1 (mask `0x63f`) within 0.05 dB of `ffmpeg astats` per channel on the six films, and the browsers' decoders give the same levels within 0.01 dB.

Whether the browser takes a PCE as-is is `effectivePceAnswer` (`src/engine/aacPceProbe.ts`):

- **Chromium** (Chrome, Edge, Silk on Fire TV): its refusal is proven, so without a stored answer the track is rewritten or decoded. The question is put once, in the background, by a real MediaSource append (`probePceCopy`: an init segment carrying the reference PCE, then one silent AAC frame with the same PCE, and the buffered range that results, 1.5 s at most), never on the path of an open: the open that raised the question takes the safe path, the following ones read the answer from `localStorage` (key `lumen-aac-pce-mse:v2`, valid for that exact user agent string). Chromium decodes a PCE with its own `AudioDecoder` (FFmpeg inside, measured) and falls back to the WebAssembly module only if it refuses the track.
- **Every other engine copies**, as all AAC was copied before 2026-10-10: acceptance depends on the *shape* of the PCE (CoreAudio decodes the 7.1 of one film, not the 5.1 of the reference file), a one-PCE probe says nothing about the others, and the "safe" decode path is not safe on WebKit, whose decoder fails on that PCE. Only a refusal observed at append time, for *that* shape and that host build (`takeCopyRefusal`, `src/engine/copyRefusal.ts`, stored under `lumen-aac-pce-refus:v1`, keyed by the bytes of the configuration and by `LumenHost.build`), makes the next open decode it. `isPceRefusalMessage` restricts what counts as such a refusal to a closed source, an element error 4 or a refused append: a picture decode failure while a PCE is being copied says nothing about the sound. When it is decoded outside Chromium, it is by the WebAssembly FFmpeg decoder, never the browser's. `takeCopyRefusal` and `noteCopyWorked` have no caller inside `src/engine`: recording the refusal and rebuilding once is the host's side of the contract, and both are exported by `src/index.ts` for it. The host asks `takeCopyRefusal(message)` on a failure before the first picture (it answers true once), reopens at the same position, and calls `noteCopyWorked()` at the first picture. (Until 0.1.25 they were `takePceCopyRefusal` and `notePceCopyWorked`; both names are exported.) The Jellyfin bridge does so since 2026-12-04, once per stream; before, such a refusal ended in a server transcode (`plugin/web/navigateur/aac-refuse.mjs`).

**AC-3, E-AC-3 and FLAC copied on the word of `isTypeSupported`** follow the same recovery since 2026-12-29: one mechanism, `copyRefusal.ts`, to which each copy says its key and which failures blame it. `MseSource` notes which buffer was refused (`noteAudioRefused`), since the error's sentence does not name it; otherwise the element's own message must name the audio decoder. Safari's "Media failed to decode" names nobody, so nothing is concluded from it. The refusal is kept with those of the PCE, per codec, channel count and sample rate, and `naturalDelivery` then decodes the track.

**"Enhance dialogue"** (`RemuxOptions.dialogue`, `RemuxPlaybackOptions.dialogue`: `"off"`, `"on"` or `"strong"`) shapes the voices inside this re-encode: `DialogueEnhancer` (`src/engine/dialogueEnhance.ts`) runs between `fold` and the encoder's channel order, on the channels the chain delivers (a 5.1 stays a 5.1, nothing is folded in order to process). It splits voice (the centre of a 3.0, 5.1 or 7.1, the mid of a stereo, the channel of a mono) from background: the voice is equalised (low cut at 150 Hz, body at 1 kHz, presence at 3 kHz) and only ever raised (a leveller driven by the voice alone); the background is attenuated, ducked while a speech detector on the voice channel hears speech (energy at 300 to 3400 Hz against full band), capped relative to the voice during speech, and compressed on its own, so an explosion never lowers the voice; two limiters at -1 dBFS, voice and background. Version 1 used one linked compressor over every channel and lowered the voice with the explosions (-11 dB measured on one scene). Any layout other than 1, 2, 3, 6 or 8 channels has no certain centre at rank 2: background compression only, no channel favoured. Filters and envelopes are reset at every seek, like the encoder.

With it on, a copied track whose decoder here yields standard order is re-encoded so that the samples pass through it (`dialogueCanShape`). That covers Dolby, DTS, TrueHD and FLAC; AAC in mono, stereo and standard 5.1 (`channelConfiguration` 6), the 5.1 decoded everywhere by the WebAssembly FFmpeg decoder, whose order is measured (L R C LFE Ls Rs, within 0.06 dB of ffmpeg on one film's dub, 2026-10-11); and Opus up to 3.0, plus 5.1 on Firefox. Not a standard AAC 7.1 (configuration 7 is a "front wide" 7.1 nothing here has measured), not an AAC with a PCE (it keeps its own decision), not Opus 5.1 on Chromium: Chromium 153's WebCodecs decoder returns Opus 5.1 out of order (L Rs C R Ls LFE), as measured in real Chromium and Firefox with one frequency and one level per channel (2026-10-11), while a 3.0 comes out L R C on both. `RemuxPlayback.canShapeDialogue(trackNumber)` tells a host whether the option has any hold on a track. Off, no processor exists and `audioDelivery` answers as before, byte for byte. Web Audio was tried first and fails on iPhone: WebKit does not route a ManagedMediaSource element through `createMediaElementSource` (the context runs, levels stay at -∞).

**Changing track has one path: the player is rebuilt** at the same position, opening directly on the new track, same format or not, on every engine, since 2026-09-22. `RemuxPlayback.requestAudioTrack(trackNumber)` answers `"rebuild"`, `"refused"` or `null` (nothing to do); the host then destroys the playback and opens a new one with the chosen track (`openingAudio(file, preferences, chosen)` opens on it if this path can play it). It is the machinery that already brings the player back after a lost source ([loss and rebuild](#loss-and-rebuild)). Holding the frame on screen, keeping a paused film paused (`startPaused`) and not charging a track change to the budget reserved for failures are the host's part ([the host contract](#the-host-contract)).

Until then a same-format change stayed **in the buffer**: the audio buffer emptied and refilled while the picture played, behind an exclusive section and a picture hold. Measured on Safari, Chrome and Firefox, it was the slower of the two (0.4 to 3.1 s median, with multi-second tails, against 0.05 to 0.35 s for a rebuild: it waited for the fragment being built, where a rebuild drops it), and on WebKit it could leave a lasting audio offset that only a seek cleared: the refill carried up to one keyframe interval of past audio, and Safari's audio renderer only re-synced to the picture if the hold won a race of a few tens of milliseconds. It was removed, with its buffer surgery and its capability probe.

**Two refusals.** A track this path cannot carry is never rebuilt onto (`"refused"`; `canCarryAudio` lets the host ask first and step aside to its own player): the rebuild would reopen on the previous track and the caller would ask again, a loop (2026-09-23). And a file with no index, past its first second: a rebuild reopens by the index, and without one it would restart the film from zero. So, like a seek on that file, the change is refused with the warning code `noIndexAudio` (`onWarning`, `src/engine/playerWarning.ts`) and the previous track keeps playing. At the very start, reading from the beginning *is* the right answer, and the change rebuilds.

Why per track: once TrueHD became decodable, 19 films mixing TrueHD and Dolby had their Dolby dub re-encoded (a second lossy generation, and work for the phone, for a track that passed intact the day before), and a re-encoded language change cost 2 to 15 s on iPhone, where a recovery rebuild took 0.3 to 0.5 s.

Rebuilding tears a *healthy* MediaSource down mid-playback. The 2026-09-03 attempt "rebuild the MediaSource" (see "One codec per file") failed because it swapped a MediaSource under a running pipeline; this tears the whole pipeline down and builds a new one on the element, and holds on device. `perTrack: false` (`RemuxOptions`, given to `Remuxer.open` and to the plan functions, not a module-level setting: two pipelines are sometimes alive at once and each must read its own) restores the per-file unification below; track changes rebuild there too. `RemuxPlaybackOptions` does not expose it: the public API always delivers per track.

Re-encoded tracks of one file still share a channel count (`unifiedAudioChannels`), never fewer than the track's own (`transcodedChannels`): when two or more tracks are to be re-encoded and their counts differ, all go out at the largest, the smaller ones completed with silent channels by `fold`. It was written for the in-buffer change (Firefox 154 on Linux accepted an init segment going from eight channels to six, kept playing the picture, and produced no sound) and is kept so that nothing delivered changes; `chooseTranscodePlan` may still lower the count for all of them.

What the first device test (2026-09-21, a language change back and forth on a 1995 film with a TrueHD 7.1 track) taught, and what now holds it:

- **Apple's AAC encoder must not be reused through `reset()`.** Every fresh encoder primed; every `InternalAudioEncoderCocoa encoding failed` followed a `reset()` + `configure()`, which is what a seek did, and a rebuild does twice. A seek now builds a **fresh** encoder with the exact configuration, bitrate included (`renew` in `AudioTranscoder`), and only the current encoder is listened to (`EncoderSink.current`): a frame or an error still queued in the replaced one used to reach the transcoder, an image from before the seek mixed with the new ones, or a failure that was no longer its own. Until 2026-09-22 a seek reconfigured without the bitrate, and the open ends with a seek: the rate asked for only served the priming.
- **An encoder that fails in use lowers the rate for the page session** (`ceilings`, per channel count), never below the last rung of the ladder (without an imposed rate Safari answers with HE-AAC, another object type). Measured on iPhone: the encoder accepts 768 kbit/s in 7.1, primes, then sometimes fails along the way, and the rebuilds that followed asked for 768 again and failed the same way.
- **The transcoder's rebuild budget decays**: three rebuilds (`MAX_ENCODER_RESTARTS`), forgotten after thirty clean segments (`GOOD_SEGMENTS_TO_FORGIVE`, about a minute of sound). Otherwise a long film spent its budget on hiccups twenty minutes apart and failed at the fourth. A read abandoned by a seek does not count. Past the budget the original failure is raised, and the engine reports the error.
- **A replacement must describe the buffer as the one it replaces**: `retryTranscoder` refuses one whose actual codec, sample rate or channel count differs from the buffer's, rather than changing a live buffer's configuration. The cause is written out in the trace: this path is taken for the decoder's failures too, and three lines reading "encoder failed" once hid a FLAC decoder crashing on every retry.
- **The end of the file is declared with a transcoder too**: once the last picture is out, the rest of the re-encoded sound is asked for once (`buildTranscodedAudio(Infinity)`), then the stream is ended (`AudioTranscoder.drained`). Until 2026-09-22 it never was, and every re-encoded film looped in its credits. A failure of that last flush is not a failure of the film: on 2026-11-08 Chrome on Android refused it (`Flushing error`) 29 s from the end after 1 h 36 without a hitch; what is already encoded is kept, the last partial frame (under 1024 samples, about 20 ms) is lost, and it is traced.
- **The rebuild reuses the bytes**: the new `HttpByteSource` inherits the size and the chunks of the one just closed for the same URL (no HEAD, no re-download; `handover` in `src/engine/byteSource.ts`, five seconds at most).
- **The bytes around the playhead stay in memory** (`keep` in `src/engine/byteSource.ts`, `keptRangeAt`): the cache evicted oldest-first while the engine reads up to thirty seconds ahead, so the region a track change re-reads (sound is interleaved with the picture) was long gone and came back over the network (9 s on a slow link, 2026-09-21). The playback now names that region every two seconds of playback (`KEEP_EVERY_SECONDS`) and on every seek; eviction passes over it (24 chunks of 1 MiB at most; the cache grew from 48 to 64 MiB so it does not eat into the read-ahead), and it survives a rebuild with the handover.
- **A pause stays a pause**: `startPaused` reaches `PlaybackGuard.opened`, which otherwise took a player opened standing still for a failed start and started it.

Segments hold exactly their own sound: `framesUpTo(endSeconds)` feeds the encoder 0.3 s past the boundary (`ENCODER_LOOKAHEAD_SECONDS`) rather than flushing at it. A flush is the only way to make a frame-based encoder hand back a part-filled frame, and it does that by padding it or throwing it away, every couple of seconds for the length of a film. The FLAC decoder is given STREAMINFO only (`streamInfoHeader` in `src/engine/flacHeader.ts`): one film carries 8 KiB of PADDING after STREAMINFO, and handed the whole header libFLAC corrupted its own heap and died at the 260th packet, 25 s in, with `Out of bounds memory access`; the same file decodes to its last packet (70 389) on STREAMINFO alone.

### Sound that starts after the picture

Since 2026-11-12. Some files have no audio block for the first seconds of a track while the picture starts at 0: a film whose AC-3 track has its first block at 30.0 s, one whose AAC dub starts at 24 s (original at 0.02 s), one whose E-AC-3 dub starts at 11.8 s, one whose AAC dub starts at 8.8 s; the container still says the track starts at 0. Almost always a dub shorter at the head than the original. A MediaSource plays only the intersection of its buffers, so nothing under the head was playable: above `LANDING_REACH_SECONDS` (15 s) the recovery restarted on the same spot until the audio buffer overflowed and playback failed; below, the landing put the head on the first sound and skipped the opening pictures.

- **The decision** is `audioLeadGapSeconds` (`src/engine/audioLeadGap.ts`), one function for the open, every seek and the diagnostics: the first sound more than `AUDIO_LEAD_GAP_SECONDS` (2 s) after the first picture read. Sound that arrives *before* the picture (the common case) is not a gap. Ordinary files sit below (tens of ms, 0.2 s of reordering); the census of 2026-11-12 (931 films) finds 63 tracks of 44 films from 0.59 to 30 s, 29 of them under 2 s (about fifteen at exactly 1.00 s). Two seconds, chosen on review: below it the landing skips one or two seconds of opening, almost always black, and re-encoding the whole film to give them back cost more (a lossy generation, a decoder on the device) than it returned. That number is the only setting to touch.
- **Filled by silence, through the re-encode**, because it is the only place where silence can be made in any codec. `withLeadSilence` puts zero PCM (the first real block's channel count and rate, ending on it to the sample, in blocks of 4096 frames produced on demand: thirty seconds of 5.1 at once would be 35 MB of zeros) in front of the decoder's stream in `AudioTranscoder.seekTo`, so every seek, rebuild and track change fills from the start of the segment's picture. Without a gap the decoder's blocks pass through unchanged (same objects). **Holes in the middle** of more than 8 ms are filled the same way: the encoder counts its samples, so everything after a hole used to play early by its length until the next seek.
- **A copied track with a gap is re-encoded** (`Remuxer.open`): the opening probe (`probeTrackStart`, the loop that already read an AC-3 or E-AC-3 frame for its description, now run for every copied track the chain decodes in standard order, `dialogueCanShape`) reads from where playback starts to the track's first block, 20 000 blocks at most. A gap there, or one a pipeline of this page saw earlier on that track (`rememberLeadGap`, kept per parsed file), opens a transcoder instead of copying; a multichannel AAC is then decoded by the measured WebAssembly decoder. If no transcoder can open (no encoder, a codec the browser does not take back), the copy of before, and the gap is skipped as it was (`action: "enjambé"`); a network failure or a read abandoned by a seek is raised as such. Hand-made silent AC-3 or E-AC-3 frames were the alternative: no browser encodes them, and nothing here could prove Apple's decoder takes ours.
- **Sound that ends before the picture.** A re-encoded track ends in silence by itself. A copied one stopped the film where its sound stopped: once the head gets there (`handSilentTrack`), the source asks to be rebuilt, and the track, remembered as short (`rememberShortTrack`), is re-encoded with its silence. A track that cannot be re-encoded here goes to the host's own player, once the file is read to its end (`facts.rebuildUseless`: reopening would change nothing).
- **Cost.** The opening of a gap file waits for the gap's bytes (8 MB for the 30 s film, 24 MB for the 11.8 s one): the only way to know where the silence ends, and they are the bytes the picture reads just after. AC-3 and E-AC-3 already paid it for their description. A gap track is re-encoded for the whole page session (second lossy generation, a decoder on the device), never a file without a gap, whose copy stays byte-identical.
- **Not covered.** A first pipeline of the page opened *past* the gap (a resume) does not know the head: a seek back into the gap behaves as before. `Remuxer.audioLeadGap()` reports the gap and what was done with it (`silence` or `enjambé`), `null` for an ordinary file.

### One codec per file (the fallback)

Behind `perTrack: false`. **Mid-buffer codec transitions do not exist here.** If a file's tracks cannot all be delivered as-is, **they are all re-encoded** (`unifiedAudioCodec`), decided at open and frozen for the life of the MediaSource; their channel counts are unified upwards too (`unifiedAudioChannels`).

All three ways of changing a live buffer's codec were tested on device (2026-09-03):

| Approach | Measured result |
|---|---|
| `changeType` | Safari accepts, then `media failed to decode`, sometimes 6 s later. Closes the MediaSource, and the picture goes with it. |
| Rebuild the MediaSource | Detaches the element; Safari does not come back. |
| `removeSourceBuffer` + `addSourceBuffer` | The API works, the result is inert: segments accepted, ranges growing, head advancing, **no sound**. The first seek closes the source. |

Every attempt to make that transition survivable was a guess about someone else's decoder, so the transition was removed instead. The third approach's code, its probe and the switch that disbelieved the probe's answer were removed on 2026-09-22 with the in-buffer track change: every track change now rebuilds the whole player, so no live buffer ever changes codec.

**Accepted cost**: on a mixed-codec file, an AC-3 track that could have passed through intact is re-encoded. It buys a language change that cannot break playback. A file whose tracks already agree, most of a library, pays nothing.

## Black bars baked into the file

The engine leaves framing to the host. It hands the element the frame the file declares and contains no
detection of black bars, no crop and no enlargement: a 2.39:1 film delivered in a 16:9 frame is shown as
the element's own fitting rules show it. A host that wants to enlarge the picture measures and scales it itself.

---

## Subtitles in the engine

The engine reads text subtitles and hands the host plain lines to draw: size, position on screen and styling are the host's.
Subtitles that are pictures are the exception, see [Image subtitles](#image-subtitles).

**What is read.** The text tracks, named once in `src/engine/subtitleMarkup.ts` (`TEXT_SUBTITLE_CODECS`):
`S_TEXT/UTF8`, `S_TEXT/ASCII`, `S_TEXT/ASS`, `S_TEXT/SSA`, and WebVTT as `S_TEXT/WEBVTT`, `D_WEBVTT/SUBTITLES` or
`D_WEBVTT/CAPTIONS` (the `D_` form, which ffmpeg writes in a WebM, puts the cue's identifier and settings on two lines
before the text: they are dropped, position included). An MP4 `tx3g` (mov_text) track is described as
`S_TEXT/UTF8` by `src/engine/mp4Demux.ts`, its text taken from the sample by `timedText`, and follows the
same path. `Remuxer.subtitleTracks()` lists the enabled tracks of those codecs, and
`RemuxPlayback.subtitleTracks` gives them to the host as `PlayerTrack`.

**Lines begun before a seek are read back through the index.** Reading resumes at the cluster of the keyframe
before the target, so a line that began earlier and is still on screen at the target never passed through the
remuxer: nothing was shown until the next line, in plain text and styled alike, after a seek not yet loaded (forward
or backward) and on opening mid-film. Measured on 2026-12-30 in Chromium, Firefox and WebKit with six-second lines
starting 1.3 s before a keyframe. Laterna's engine, from which this one comes, has the same gap (its remuxer, run on
the same file: a seek to 31 s yields the line of 38.7 s, not the one on screen since 28.7 s); only its image subtitles
read back their block (`pgs/blocks.ts`). Both mkvmerge and ffmpeg index every subtitle block with its place and
duration (`CueRelativePosition`, `CueDuration`), so `Remuxer.seekTo` asks the index for the blocks that cover the target
and lie before the cluster it restarts from (`subtitleLookback.ts`), and reads them alone (`indexedBlock.ts`), without
waiting: they leave with the next segment. Nothing is read when no line covers the target or when it already left in
a segment (a resume after a pause in reading goes through `seekTo` too). Otherwise two exact range requests of 16 KiB
(the cluster header, then the blocks: the lines of every language at one instant sit side by side), outside the 1 MiB
chunk cache, at most 32 lines. The subtitles of a segment dropped by a seek during its construction are passed on all
the same (`MseSource.passSubtitles`): the remuxer counts them as sent, and WebKit, whose opening seeks again at once,
lost the line one time in two. No picture or sound path changes.

**Every text track is collected in one pass, as the file is read.** Every sample of the file passes through
the remuxer anyway, so picking the subtitle ones out costs no extra reading, and text weighs nothing next to
the pictures. `Remuxer.buildSubtitles` turns the pending subtitle samples of a segment into `TrackedCue`
(`track`, `startSeconds`, `endSeconds`, `text`) and returns them in `RemuxSegment.subtitles`, for *every*
text track and not only the one on screen. Collecting only the selected track would mean re-reading the file
whenever the viewer changes language, and re-reading means re-appending media the browser has already
played, which it catches up on at speed: a change of subtitles came with a second of fast-forward.

- The lines are **timed on the player's clock**: the remuxer adds the presentation delay to each start, so
  a line appears with the picture it belongs to rather than a fifth of a second before it.
- A sample with no duration stays up 3 s (`SUBTITLE_FALLBACK_SECONDS`), long enough to read a short line.
- A sample whose text is empty once the markup is removed is dropped.

**Kept, deduplicated and bounded in `RemuxPlayback.collect`** (`src/engine/remuxPlayback.ts`).

- A re-read (a jump backwards, a resume, a network cut) returns the lines of the stretch read again. Kept
  twice, they were shown twice once simultaneous lines were drawn together. A line is therefore recognised
  by its track, its start to the millisecond and its text, and added once.
- Past 600 lines held, the list is cut to a window around the playhead: 60 s behind
  (`CUE_HISTORY_SECONDS`) and 120 s ahead (`CUE_FUTURE_SECONDS`). A window behind only is not enough once
  seeking is involved: jump backwards and every line gathered further along the film is still "ahead", so
  nothing is ever dropped and the list grows with each seek. A window on both sides bounds it whatever the
  viewer does.

**Reading a line: `subtitleAt(seconds, track)`.** The host asks several times a second for the text at the
element's current time. `track` defaults to the selected track; given, it reads another track of the file
from the same lines already in memory (a host that draws two subtitles at once uses it), without changing
the selection. The list is scanned in place: it does not care that seeking leaves the lines out of order.
The result is `null` when no track is selected or nothing covers the instant.

**`selectSubtitleTrack(trackNumber | null)` is a change of filter and nothing else.** Every text track's
lines are already in hand, so there is nothing to fetch and nothing to disturb. `currentSubtitleTrack`
reads it back. The engine never selects a subtitle track on its own: a new `RemuxPlayback` starts with none.

**Markup is stripped in one place**, for internal tracks and external files alike
(`stripSubtitleMarkup`). There used to be two paths to the same screen and only one that cleaned: a film
whose four internal tracks are SubRip showed an italic line wrapped in its tags. It works in a single pass:
the regular expressions it replaces were quadratic, and a forged block of a megabyte of `<` froze the page,
subtitles off included, since every text track is decoded.

- Everything between angle brackets goes: `<i>`, `<b>`, `<font color="…">`, WebVTT's `<v Speaker>` and its
  karaoke marks `<00:00:01.000>`. The cut is deliberately wide: a line containing "5 < 10" and a ">" further
  on would lose its middle. Nobody has met it, and tightening it would bring the karaoke marks back.
- ASS override blocks (`{\an8}`, `{\i1}`) go too. They appeared on screen, slipped into SubRip tracks
  (forced subtitles of a series, 2026-09-22). In SubRip only the blocks starting with a backslash are
  removed, because a brace can be text there; in ASS every brace is a block (comments included).
- **One thing is kept: the position the file asks for.** A `\anN` found in the override blocks is put back
  at the head of the line as `{\anN}`, unless it is `\an2` (bottom centre, the default) or nothing is left
  to say. `subtitlePlacement(text)` reads it at drawing time and returns `{ text, top }`, `top` being true
  for `\an7`, `\an8`, `\an9`. Forced subtitles that translate a text in the picture (a sign, a book title)
  are often placed at the top so as not to hide it. A host that draws the lines calls `subtitlePlacement`
  on what `subtitleAt` returns, or the marker shows.

**ASS/SSA are rendered without their styling**: dialogue only. `subtitleText` takes the text of a Dialogue
block (what follows the eighth comma), turns `\N` into a line break and `\h` into a space, and strips the
rest: formatting, positioning and embedded fonts are discarded. This does not show on ordinary dialogue and
makes a placed sign a bottom line like the others. A deliberate trade: offering them plain beats denying
subtitles to 218 files of the reference library because of their formatting.

**Styled rendering is a separate entry.** A host that wants the author's styling imports `@lk59/lumen-core/ass`,
which draws the track with libass in a worker, timed on the picture. The engine's part is additive: the remuxer also
keeps each ASS block whole (`RemuxSegment.styled`, only when the segment has some), `RemuxPlayback.styledSubtitles(track)`
hands them over with the track's header, and the attached fonts are read only when asked. The plain-text path above is
unchanged. See [`STYLED-SUBTITLES.md`](STYLED-SUBTITLES.md).

**Overlapping lines are shown together** (`simultaneousText`), in the order they appeared, two at most
(`MAX_SIMULTANEOUS_CUES`: beyond that the lines cover the picture more than they help). Two people speaking
at once, or a sign translated during a dialogue, are two cues covering the same instant; each path used to
show only one of them, and not the same one (the first found for the file's tracks, the last started for a
file alongside). The same text twice is not two lines (an ASS track stacking layers): it is shown once. The
result stays at the top only if every line asks for it: a sign at the top and a dialogue at the bottom
cannot be drawn in both places by one paragraph, and at the bottom both stay readable.

**Subtitles in a separate file** (`src/engine/externalSubtitles.ts`). Nothing in a container names the
files that sit beside it, so only the host, which sees the folder through its media server, knows they
exist. On the reference library (688 films, 2026-09-18) ninety films have no text subtitle inside the
container at all.

- The host gives an `ExternalSubtitleSource` (`id`, `language`, `title`, `url`) and calls
  `ExternalSubtitleTrack.load(source, signal)`. The file is fetched whole, with the host's request headers:
  a two-hour film's subtitles are on the order of a hundred kilobytes, so streaming them would buy nothing,
  and holding them in memory makes a jump backwards a lookup rather than a re-parse.
- `parseSubtitles` reads WebVTT and SubRip, which differ here only in the comma of a timestamp and a header
  line. A fraction is scaled by its own length (".5" is half a second), carriage returns are removed, cues
  are sorted by start, markup is stripped by the same `stripSubtitleMarkup`, and WebVTT escapes (`&amp;`,
  `&lt;`, numeric entities) are decoded afterwards by `decodeCueEntities`: a `<track>` element decodes them
  by itself, a player that draws its own lines showed `&lt;font color="` on screen (2026-11-18).
- `textAt(seconds)` bisects to the last cue starting at or before the instant, walks back over at most 32
  cues to find those still covering it (a sign of several seconds may have started well before the lines
  that overlap it, and eight lost it), and returns them through `simultaneousText`.
  `ExternalSubtitleTrack.fromCues(id, cues)` builds a track from cues already in memory.
- External ids are negative (`isExternalTrack`), container track numbers are positive: they never collide.

**`presentationDelay`.** The remux places the picture on the player's clock with a fixed delay over the
file's clock, because pictures are reordered before being shown: the reordering depth measured in the first
segment plus three frames of margin (`DELAY_MARGIN_FRAMES`), fixed for the whole stream. Lines from the
container already carry it. A subtitle file is timed on the file's clock, and read as it is it arrived that
much early: a quarter of a second on an HEVC film (2026-09-23). `RemuxPlayback.presentationDelay` gives the
value in seconds; a host reading an external track asks for `textAt(currentTime - presentationDelay)`.

### Image subtitles

Blu-ray (PGS) and DVD (VobSub) tracks are pictures. They are listed apart, in `RemuxPlayback.imageSubtitleTracks`: `subtitleAt` has
no text to give for them, and a host that draws only text would have a mute entry in its menu. DVB subtitles (television
recordings) are in neither list.

`ImageSubtitles` (`src/engine/imageSubtitles.ts`) draws them, without a framework. One per film, given to every opening:

```ts
const images = new ImageSubtitles(video);
const probe = await probePlaybackPath({ streamUrl, startSeconds: 0, onError, imageSubtitles: images });
const playback = await probe.start(video);
images.select(playback.imageSubtitleTracks[0]?.number ?? null); // null: none
images.destroy(); // with the player
```

`size` (a factor), `delay` (seconds) and `margins` (`{ top, bottom }`, the pixels your controls cover) may be set at any time. The
layer goes right after the `<video>` in the same parent; make that parent full screen, not the video.

- **Nothing more is read while the film plays.** The main reader hands the blocks over as they go by (`listenToImageBlocks`,
  `mediaFile.ts`), and they are kept compressed, 8 MB at most, the farthest from the head dropped first.
- **A seek into the middle of a line.** Its block is behind the head. The Matroska index says where it is
  (`CuePoint.blockOffset`), and it is read alone, in 32 KB pieces (`thriftySource.ts`), three attempts at most. Meanwhile nothing
  shows, never the previous line. Without that index entry, the line is missing until the next one.
- **When it leaves**: the block's duration, or the one a DVD packet carries, or the next block.
- **Where and how large**: the text is cut out of the disc's frame and placed on the line of ordinary subtitles, at the top when the
  disc puts it there. At the disc's own coordinates it fell into the black bars, or off a phone's screen. Its size is that of a
  line of text (`subtitleFontPx`), not the disc's, made for a television. DVD pixels are not square: this is corrected.
- **Colours**: PGS in BT.709 above 576 lines and BT.601 below, limited range; VobSub as the track's header gives them.
- **A damaged block is a missing subtitle**, never a failure: every size is bounded before any allocation.

**With the Jellyfin bridge**, none of the above draws anything: jellyfin-web keeps drawing its own
subtitles, from the cues its server sends, and its own track menu. Those cues are timed on the file's
clock, so the bridge only shifts them. `alignSubtitles` (`plugin/web/src/bridge.ts`) listens to
`timeupdate` and, when `presentationDelay` exceeds 20 ms, adds it once to the start and end of every cue of
the element's text tracks (the end first, so that a cue never ends before it starts). This reaches only the
cues placed in a browser text track; subtitles drawn by jellyfin-web's own renderers (ASS, PGS) have their
own clock and keep that lead.

---

## Track selection

The engine chooses one thing by itself: the audio track it opens on. Subtitle choice and account
preferences belong to the host, which passes them in.

**A track as the host sees it** is a `PlayerTrack` (`src/engine/playerTrack.ts`): `number`, `codecId`,
`language`, `name`, `isDefault`, `isForced`, `channels`, `isHearingImpaired`, and for audio `delivered`
(`{ channels, copied }`, what this path would deliver of it). `fromMatroskaTrack` is the only conversion
from the container's description. Labels are the host's: the engine writes no track name.

**Comparing languages is not a string comparison** (`src/support/trackPreferences.ts`). Measured on the
reference library:

- The container writes `fre`, the account writes `fra`: the bibliographic and terminological halves of
  ISO 639-2. **Twenty languages** have this double spelling. `normaliseLanguage` brings `fre`, `fra`, `fr`,
  `fr-FR` and `FR` to `fr`; `und`, `mis`, `zxx` and `mul` to no language; an unrecognised code is lowercased
  and kept, so two files agreeing on an unusual language still match.
- Track names are free text: `FR VFF : AC3 5.1`, `VFQ`, `French (France)`, `Espagnol [VO]`.
- **The code wins over the name** (`trackLanguage`); the name is read only in the absence of a code (3 audio
  tracks out of 1425), and is never allowed to contradict a code.
- `VO` does not mean English. It means the track is not dubbed, which says nothing about its language, as
  `Espagnol [VO]` shows.
- **Audio descriptions and commentaries are never chosen automatically** (`isAudioDescription`,
  `isCommentary`): `French (France) AD` is a real-world track name, and handing a description mix to someone
  who asked for French is worse than handing them the file's own default.

**A Matroska track with no `Language` element is English** (`src/engine/matroska.ts`). The specification
says so, and many muxers rely on it: one film declares `fre` on its French track and nothing on its English
one. Reading that as `null` made every such film unreachable for an account set to English, subtitles
included; the giveaway was that the media server reported `eng` for the same track. When two readings of
one file disagree, that gap *is* the bug. MP4 is the opposite case: its language field is always written,
and `und` means exactly that (six of the fourteen MP4 files of the library declare it on their sound, and
FFmpeg reports them `und` too), so it stays unknown. A Matroska track without `FlagDefault` **is** a default track, as the
specification says; for subtitles, only when another subtitle track of the file writes the flag. MP4 has no default flag either: the track's "enabled"
flag stands in for it, as FFmpeg does.

**Which audio track is opened, in order: the language asked for (100), then what this path can carry (20),
then the most channels *delivered*, then a copied track over a re-encoded one, then the file's own default
flag, then file order** (`rank`). An audio description loses 200 and a commentary 150. A track with no
language scores 10: it is not evidence of anything, and is never mistaken for the language asked for.

- **Delivered channels** are the lesser of the source and what this browser's encoder outputs
  (`deliveredAudio` in `src/engine/remuxer.ts`): the copy answer of `audioDelivery`, the channel count of the
  re-encoding plan the browser accepted, and for an AAC with a PCE that is decoded, what `aacPlan` keeps of
  it. Counting source channels opened a TrueHD 7.1 on an iPhone (decoded in WebAssembly and re-encoded to
  AAC 5.1, Apple's AAC stopping at six channels) beside an AC-3 5.1 that would have been copied untouched.
  Where the 7.1 really comes out as 7.1 (Firefox's eight-channel Opus), it still wins.
  `primeAudioDelivery` asks the browser for those plans before the choice (a few `isConfigSupported` calls,
  nothing read from the file); until it has run, the source's channels are used.
- **Twenty points for "plays here"** are enough to separate two tracks of the same language, never enough
  to pass the language asked for: an unplayable track in the right language stays preferable to a playable
  one in another.
- **The default flag comes after richness.** It used to be worth points *in the score* and so outranked
  channels, which opened a film on its stereo track, flagged default, while the 5.1 in the same language sat
  next to it.



**The track is chosen before the pipeline is built** (`openingAudio`, `preferredAudio` in
`src/engine/remuxPlayback.ts`). It used to be built on the file's default and switched a second later,
which cost 429 ms on a copied file, 1 784 ms on DTS and 7.9 s on the slowest device measured. The order of
authority, from `RemuxPlaybackOptions`:

1. `audioTrackNumber`: the track the viewer chose, when this pipeline replaces another one (a rebuild). **The
   viewer's choice always wins**, including after a rebuild.
2. `pickAudioTrack(tracks)`: called once, after the header is read, with the audio tracks in file order
   (each with `delivered`), for a host that knows the track only by its rank. `null` leaves the choice to
   the engine.
3. `audioPreferences` (`TrackPreferences`: `audioLanguage`, `subtitleLanguage`, `subtitleMode`,
   `playDefaultAudioTrack`): `chooseAudioTrack` over the tracks this path can carry. It returns nothing
   when `playDefaultAudioTrack` is set, when no language is asked for, or when the best track is not in the
   language asked for.
4. Otherwise the language of the file's default track is held onto, and the richest carriable track in that
   language wins (delivered channels, then the copy). On the reference library the default track is
   regularly DTS in one language with only a stereo track beside it in another: silently switching language
   is a worse surprise than dropping from surround to stereo.

A number from 1 or 2 that this path cannot carry is ignored and the choice falls through to 3 and 4. When
no audio track can be carried at all, the file's own default is returned so that the refusal names its real
codec.

**A track is never selected on the grounds that it is the only one left.** Without the requested language,
`chooseAudioTrack` returns `null` rather than a guess: a viewer who asks for French and gets handed the only
other track has been given a film in a language they did not ask for, and told nothing about it.

**The opening choice and the host's own choice must agree**, or the switch that choosing early avoids
simply comes back. A host that applies account preferences itself uses the same function with the same two
questions, which is why `RemuxPlayback.audioTracks` carries `delivered` on every track.

**Changing track during playback** is `requestAudioTrack(trackNumber)`. It answers `"rebuild"` (the host
reopens at the same position with `audioTrackNumber`), `"refused"` (a codec this path cannot carry, asked
beforehand with `canCarryAudio`; or a file without an index past its very beginning, with the
`noIndexAudio` warning), or `null` when there is nothing to do. See [Loss and rebuild](#loss-and-rebuild).

**Subtitle choice** is not made by the engine. `src/support/trackPreferences.ts` holds `chooseSubtitleTrack`
with the rules of Jellyfin's five modes (`Default`, `Always`, `OnlyForced`, `Smart`, `None`), but nothing in
the engine calls it and it is not part of the public entry point; the host selects with
`selectSubtitleTrack`. Its rules, for a host that reuses them:

- An account with **no subtitle language** gets only what the file's flags designate: a forced track *in
  the audio's language*, else a default one, else none, except in `Always` mode. Reading the empty language
  as "any language" switched on the first full track, whatever its language (2026-09-24).
- When the audio is already in the subtitle language (`Smart`, `Default`), only a forced track applies.
- A forced track is recognised by its flag, or by its title when the flag is missing (`isForcedTrack`): 51
  tracks out of 392 said "forced" in their title without the flag set (2026-09-20). Only unambiguous forms
  are recognised (`forcé`, `forcée`, `forcés`, `forcées`, `forced`), never `force` or `forces`.

**With the Jellyfin bridge**, account preferences never reach the engine: the server has already applied
them (and the viewer's menu choice) when it names the media source's `DefaultAudioStreamIndex`. The bridge
passes no `audioPreferences`; it gives `pickAudioTrack`, which calls `audioTrackFor`
(`plugin/web/src/rules.ts`): the rank of that stream among the server's internal audio streams, sorted by
index, is the rank of the engine's track in file order. If the server lists a different number of internal
audio streams than the engine found tracks, the order proves nothing and the bridge returns `null`, leaving
the engine's own choice. Without this, a check opened on the track the engine prefers and the opening that
followed on the server's: two encoder start-ups for one film whenever the two differed (a file whose default
is one language, an account set to another). A change of track from jellyfin-web's menu goes through the
same translation and reopens the stream on the new track at the current position.

---

## Seek lifecycle

A seek's state lives in one object, `SeekLifecycle` (`src/engine/seekLifecycle.ts`), owned by
`MseSource`. Until 2026-09-22 it was three separate variables read and written in twenty-two places, and
the audit of that day found their crossings rather than their roles. The states:

- *requested* (`requested`): asked for and not yet served. A burst asks for dozens; only the last counts.
- *serving* (`lastTarget`): the target the source is serving or has placed.
- *own move* (`expectOwnMove`, `isOwnMove`): a token set when the source itself writes `currentTime`, so
  that the `seeking` event that follows is recognised as its own. It is taken by the first `seeking`
  within 0.25 s of that position and expires after 2 s. Until 2026-09-22 the source recognised its own
  moves by nearness to `lastTarget` alone, which lasts: any viewer seek within 0.25 s of the last
  position the source had placed passed for the source's own, hours later, and "watch again" at the end
  of a film stayed frozen at 0:00 because the source had placed the playhead at 0.24 s when opening.
- *in flight* (`intent`): from the `seeking` event until the playhead reaches the target.
- *arrived*: `arrive` clears the intent when `seeked` finds the playhead at its target.

`seekPending` (requested and not served, or served and not arrived) is what the host reads.

The two rules are written once, in `src/engine/seekArrival.ts`: arrived means within 1.5 s of the target
(`seekArrived`, wider than any deliberate step around a target), and a file with no index can only be
reached within its first second (`reachable`, `NO_INDEX_REACH_SECONDS`), because without a cue point
reading can only restart from the beginning of the file. There were four copies of the first and three
of the second on 2026-09-22, equal that day by luck.

```mermaid
flowchart TD
    EV["Element fires seeking<br/>SeekLifecycle.started sets the intent"] --> OWN{"isOwnMove"}
    OWN -->|"yes: the source wrote this position"| FILL["fill, nothing to serve again"]
    OWN -->|"no: the viewer or the host moved"| MEM{"Target in the playable ranges<br/>and no request waiting"}
    MEM -->|"yes"| SERVEDMEM["Path: memory<br/>nothing is read"]
    MEM -->|"no"| EDGE{"Loaded media starts<br/>within one frame after"}
    EDGE -->|"yes"| SNAP["currentTime set on that start<br/>seeking fires again, on loaded media"]
    EDGE -->|"no"| REQ["MseSource.seek<br/>SeekLifecycle.request, remuxer.prepareSeek"]
    OTHER["Host seek, recovery ladder,<br/>pause guard"] --> REQ
    REQ --> PERF["performSeek<br/>serves the latest request only"]
    PERF --> REACH{"reachable"}
    REACH -->|"no index"| WARN["onWarning noIndexSeek<br/>playhead back to lastPlayedAt"]
    REACH -->|"yes"| ZONE{"Inside a held<br/>unreadable zone"}
    ZONE -->|"yes"| HAND["arriveAtZone<br/>onError with unreadableZone"]
    ZONE -->|"no"| KEPT{"keptAfter: loaded media<br/>starts shortly after the target"}
    KEPT -->|"yes"| PREP["Path: prepend<br/>loaded media kept, gap read in front"]
    KEPT -->|"no"| FULL["Path: full<br/>both buffers cleared in parallel"]
    PREP --> MOVE["remuxer.seekTo, expectOwnMove,<br/>currentTime written, SeekLifecycle.served"]
    FULL --> MOVE
    MOVE --> LAND["Appends arrive<br/>guard.nudgeIntoBuffer, landingFor, SeekLifecycle.moved"]
    LAND --> SEEKED{"seeked: playhead within 1.5 s<br/>of the target"}
    SEEKED -->|"yes"| DONE["Arrived<br/>intent cleared, seekPending false"]
    SEEKED -->|"no"| AWAY["watchForHeadAway<br/>recover towards the target"]
    AWAY --> REQ
```

**How a seek is served.** The transport controls of a `<video>` write straight to the element, so the
`seeking` event is the only notice that the viewer asked to be somewhere else (`onSeeking`). Three
paths, recorded for the host as `seekPathFor(target)` (`"mémoire"`, `"devant"`, `"complet"`):

- **Memory.** A target inside what the element can play needs no work from the file. Not while an
  earlier seek is still waiting, though: that one is about to clear these buffers and place the playhead
  on its own target, and a finger passing back over a still-loaded stretch during a burst was returned
  to the position before last (fuzz, 2026-09-24). Through the ordinary path the last gesture wins.
- **One frame before the loaded media** (2026-10-28). After a seek the loaded stretch begins at the
  keyframe it arrived on, and a "-10 s" that falls back onto it missed it by a few milliseconds (audio
  there starts 30 ms before the picture, measured on Firefox): a full seek, 1.2 to 1.5 s of waiting in
  4K, for one frame of difference. A target at most 1/24 s (`ONE_FRAME_S`) before the start of loaded
  media is placed on that start. This is not a keyframe-snapped seek: the target moves by one frame at
  most, and only towards media already there.
- **Prepend** (`keptAfter`, 2026-11-18). A target that falls before the loaded media, by at most half
  the lead aimed at (`PREPEND_SHARE_OF_AHEAD`), keeps that media and reads only what is missing in front
  of it. After an opening or a seek the loaded stretch begins at the arrival keyframe and a "-10 s"
  misses it by about five seconds: 79 of the 210 out-of-buffer seeks recorded over one week, each of
  which cleared everything, the thirty seconds of lead included, to re-read the same bytes (median
  323 ms in 1080p on iPhone, 776 ms in 4K, 1.4 s in 4K on a Mac; 10.2 s once). The kept lead is cut to
  what an ordinary seek would hold from the target, since the byte ceiling would not hold the gap on top
  of it. The prepend read stops at the first keyframe at least 0.5 s after the start of the kept media
  (`PREPEND_STOP_MARGIN_S`), so it re-reads that media's first group, which replaces its own
  identically; stopping on the start itself would leave a hole where a restart on a CRA keyframe drops
  the RASL pictures shown just before it. At the join (`joinKept`) reading resumes at the end of the
  kept media, whose last group is removed and re-read in one piece. If the join did not take, that same
  re-read replaces the kept media: the ordinary seek, slightly longer. The playhead goes to the target
  asked for, not to a keyframe.
- **Full.** Everything else: both buffers are cleared, in parallel (each has its own queue; one after
  the other, a seek waited for the sum, 187 ms on an iPhone before the first byte of new media), without
  `abort()`, and the reader is repositioned.

**Rules.**

- **Coalesced, not queued.** Dragging a scrub bar asks to be in dozens of places; serving each in turn
  means every one is stale before its media arrives. `performSeek` waits for the read in flight (moving
  the reader under it would leave the demuxer mid-cluster), then serves the most recent request
  directly, and asks the same question again after the buffers are cleared (bench of 2026-09-22: five
  seeks in 0.6 s took 6.5 s to reach the last one). Every seek bumps a generation so that appends
  already in flight are recognised as stale and dropped, and the fill loop stops reading as soon as a
  request is waiting.
- **The network is told at once** (`remuxer.prepareSeek`), without waiting for the seek to be served:
  reads for the position being left are cut and those of the seek start. Without that a seek waited for
  the end of a read that was already useless, up to two seconds from a distant server.
- **Clamped to the media**, as an element clamps its own `currentTime` (0.25 s before the end). A time
  past the end otherwise sends the reader where there is nothing to read. The request is released as it
  was made, not as clamped: compared after clamping, a seek past the end never released it, and both the
  fill loop and the watchdog stayed stopped in front of it.
- **A file with no index refuses a seek** beyond its first second: restarting from the beginning and
  reading forward would look like the player thinking very hard and then, minutes later, arriving. The
  host receives the warning `noIndexSeek`, the request counts as served (left pending, the film froze at
  the end of what was loaded), and the playhead returns to where it was last playing (`lastPlayedAt`),
  not to the last position the source placed.
- **A deliberate step around the target moves the target with it** (`moved`): landing on the first
  media, a frozen-clock nudge, a re-asserted pause position. None of these is a departure.
- **The own-move token is set when the position is written**, not when serving begins. Set earlier, it
  covered the wait for the read in flight (a second and more on a slow network), and a viewer who seeked
  to exactly that position meanwhile saw the gesture taken for the source's and ignored (fuzz,
  2026-09-24). For the same reason an opening away from zero records its target (`serving`) but sets no
  token until the playhead is actually placed.
- **The landing licence is granted only once the buffers are cleared**, and for a prepend only once the
  join is made. Granted earlier, the guard could place the playhead on the *old* media during the clear:
  "-10 s" from 62 s with a buffer starting at 60.2 s became 60.2 s.
- **One landing for opening and for seeking** (`landingFor`). The playhead stays on the target if media
  covers it. Otherwise it goes one frame inside (`LANDING_INSET`, 0.04 s, never past the end of the
  range) the first media that starts after the target, up to 15 s later (`LANDING_REACH_SECONDS`). An
  index is not exact: asking one file for 1568 s produced media that begins at 1570.6, and no amount of
  waiting or seeking again makes it cover 1568. Opening used to land exactly on the media's first
  instant, which WebKit leaves unresolved, and reached only 1 s ahead, so a sparse index could only be
  joined through a recovery that re-read the file.
- **One detector for a playhead out of place** (`watchForHeadAway`), with two shapes. *During a seek*,
  the playhead moves away from its target without arriving: on an iPhone bench (2026-09-22), three seeks
  across eight films went 20 to 650 s past their target and one was returned by Safari to its old
  position, while the element said it was seeking, which blinded every other watch. The playhead is sent
  back to the *target*. While the element is still `seeking`, the detector waits up to 6 s
  (`FROZEN_SEEKING_MS`): a browser applies `currentTime` at once and fires `seeking` only afterwards, and
  in that interval a burst has already moved the playhead towards a target not yet announced (five
  seeks in 0.4 s, and the detector pulled the playhead 935 s back, undoing the last seek asked for).
  *After arrival*, a clock that runs three seconds with no media under the playhead
  (`RUNAWAY_REPORT_SECONDS`) resumes from where it is. Both go through the recovery ladder, and both are
  reported once a minute at most through `onStall` with `runaway: true`. When the ladder is exhausted,
  `handOver` keeps the position the host rebuilds from, which is the target and not wherever the
  playhead ran to.
- **Any deliberate move tells the pause guard** (`forgetPause`), including a step within what is already
  buffered. A forward seek made while paused was pulled back to the pause position on resume.
- **The host forgets the target it asked for** once the source says the seek is over (`seekPending`),
  even if the playhead landed elsewhere (first media, next keyframe): the source is the one that knows.
- **No clock hold during a seek.** A WebKit-only `playbackRate = 0` hold was tried and removed on the
  same day. Across two iPhone benches, Safari still moved a playhead back to its old position with the
  clock held, and the out-of-place detector caught it both times. The hold also silenced the frozen-clock
  and stall watches. Safari fires no `requestVideoFrameCallback` at rate 0, so the release cannot wait
  for the first picture either.
- **A reader filling a place the viewer is not** is caught in the fill loop: media that exists and sits
  more than 10 s from the playhead (`MISPLACED_SECONDS`) triggers a recovery towards the seek's target if
  there is one. An empty buffer is not a misplaced reader (the element's ranges are the intersection of
  both buffers, so clearing audio empties them all; read as "infinitely far", this once fired three
  recoveries in nine seconds and Safari closed the source), nor is an opening still waiting for its
  media, nor a seek whose reader is still approaching from the keyframe before the target (a credit roll
  in a single 35 s group, 2026-09-28: every append read as "media 32.9 s from the playhead").

## Loss and rebuild

Playback breaks in two ways. Either the engine can still act on its own source (a stall, a frozen
clock, a refused append) and climbs a ladder of recoveries that never ends in silence; or the source is
gone or has nothing left to try, the engine says so (`lost`, `onError`), and the host builds a new
pipeline at the same position. A third exit, an unreadable zone in the file, is described in
[Unreadable stretches in a file](#unreadable-stretches-in-a-file).

```mermaid
flowchart TD
    subgraph TRIGGERS["What asks for a recovery"]
        T1["watchdog: nothing under the playhead,<br/>no read in flight, no append for 700 ms"]
        T2["FrozenClockWatch: clock still on media<br/>after 3 nudges of 0.08 s"]
        T3["watchForHeadAway: seek gone elsewhere,<br/>or clock running on nothing for 3 s"]
        T4["fill loop: refused append or seek, 8 segments<br/>that change nothing, misplaced reader, evicted media"]
    end
    T1 --> REC["MseSource.recover<br/>RecoveryLadder.recover"]
    T2 --> REC
    T3 --> REC
    R4 -->|"no"| REC
    REC --> SAME{"Same spot tried 3 times within 5 s,<br/>or 8 attempts without playback"}
    SAME -->|"no"| R1["Rung 0: seek to the playhead again<br/>buffers cleared and re-read"]
    SAME -->|"yes"| ESC{"escalate: keyframe step<br/>already used since playback"}
    ESC -->|"no"| R2["Rung 1: next indexed keyframe<br/>0.1 s inside its group"]
    ESC -->|"yes, or no keyframe ahead"| HO["Rung 2: handOver<br/>stuck, position kept, onError playback"]
    R1 --> PLAY{"Clock really plays 3 s<br/>on media"}
    R2 --> PLAY
    PLAY -->|"yes"| RESET["Ladder back to rung 0"]
    PLAY -->|"no"| REC
    T4 --> R4{"More than 3 failures in a row<br/>with no accepted append"}
    R4 -->|"yes"| ERR["onError playback or network"]
    CLOSED["Platform takes the MediaSource back<br/>closed, or its buffers removed"] --> LOST["lost is true<br/>LossRecord.noteLoss keeps the state"]
    HO --> LOST
    LOST --> HOST{"Host: rebuild budget left"}
    ERR --> HOST
    HOST -->|"yes"| REBUILD["destroy, new pipeline at position<br/>next keyframe if the same place failed twice"]
    HOST -->|"no"| OWNP["The host's own player takes over"]
    REBUILD --> PLAY
```

**The watchdog (250 ms, `WATCHDOG_MS`).** Everything else in `MseSource` reacts to an event: the element
announcing a seek, the system asking for data, a buffer reporting an append. Each of those can fail to
arrive, and the symptom is always the same: the playhead is somewhere no media is, and the reader is
filling somewhere else. So the watchdog watches that one fact on a timer, precisely because the failure
mode is that no event comes.

- It leaves alone a paused element (the frame on screen is already drawn, and seeking underneath would
  land the resume elsewhere), a seek already requested, an opening that still waits for its media, a
  film that has ended, a held network outage and a source that has handed over. A file read to its end is
  still watched: over its last thirty seconds, a frozen clock used to be nobody's business.
- **A playhead with nothing under it**, no read in flight and no append for 700 ms (`STALL_TIMEOUT_MS`)
  is recovered. A read in flight means media is on its way; whether it is on its way to the right place
  is the fill loop's own check. Waiting on a clock instead would mean guessing how long a segment takes
  to arrive, and guessing short, as a 4K file over a slow link showed, means seeking again to the very
  place already being fetched. An empty buffer is not a lost player: the element's ranges are the
  **intersection** of both buffers, so emptying audio empties them all.
- **A playhead on media** has only one stall left, a clock that has stopped anyway: the frozen clock.
- **A stall is reported, not only fought** (`onStall`): a clock that covers less than a second in 5 s
  (`STALL_REPORT_MS`) while the element says it is playing, once per stall and at most once a minute. The
  facts are flat (position, `readyState`, both buffers near the playhead, lead, recoveries, nudges, the
  network as the browser sees it, the last twenty seconds of the trace) and there is nothing to act on:
  the recoveries are already under way. It exists because of a "-10 s" on an iPhone (2026-09-22) that
  sat between 166 and 167 s for nineteen seconds, of which nothing remained afterwards. A seek waiting
  for its media and an opening waiting for its first media are waits for the network, not stalls.

**The frozen clock** (`FrozenClockWatch`, `src/engine/mseFrozenClock.ts`). Playing, playhead on media,
seconds of lead, and the clock not moving: the inverse shape of every other stall, and nothing could see
it. An episode opened from the beginning reported itself as playing, with twenty seconds buffered ahead,
and stayed at 0:00: the element was waiting on a seek to the exact first instant of the buffered range
that never completed. It is answered just as bluntly: the position is asked for again, slightly further
on, which completes a seek that never resolved.

| Constant (`mseTuning.ts`) | Value | What it bounds |
|---|---|---|
| `FROZEN_CLOCK_MS` | 1500 ms | A clock standing still while playing with media ahead, before it is pushed |
| `FROZEN_SEEKING_MS` | 6000 ms | The ceiling of that patience while the element is still `seeking` |
| `SEEKING_PATIENCE_PER_SECOND_MS` | 500 ms | Added per second of media to decode before the target, while `seeking` |
| `FROZEN_OPENING_MS` | 400 ms | The first push of an opening frozen at the edge of its media |
| `OPENING_EDGE_SECONDS` | 0.5 s | What "at the edge" means: decode distance from the start of the range |
| `OPENING_REASSERT_MS` | 100 ms | One re-request of the position after the opening landing, if nothing moved |
| `OPENING_PLAYING_GRACE_MS` | 600 ms | What an element that just fired `playing` is given to show its first picture |
| `FROZEN_STEP` | 0.08 s | How far the clock is pushed |
| `MAX_FROZEN_NUDGES` | 3 | Pushes before a real recovery |

- **Only with lead.** A clock that is not moving because the buffer ran dry (less than 1 s ahead) is an
  ordinary wait, and the fill loop is already on it. "Moved" means more than 0.05 s since the last tick;
  `play` and `playing` both reset the measure, so that the watch never pushes an element that has just
  been handed back.
- **Three nudges of 0.08 s**, each one told to the seek lifecycle and the guard as a deliberate step.
  The step is deliberately larger than the movement threshold: a step exactly its size read as not
  having moved on the next tick. The movement is measured from where the nudge put the clock: measured
  from before it, the 0.08 s passed for playback and reset the counter (twelve nudges on one film, never
  a recovery).
- **Past three nudges, a real recovery**, once per 1.5 s: `recover(now + 0.08)`, and `handOver` if the
  ladder has nothing left. Leaving the element alone after the third nudge used to be the end of it, for
  as long as the clock stayed put, which is to say for ever. The recovery's own 0.08 s step is not
  playback either: counted as such, it reset the nudges after every recovery (three nudges, a recovery,
  three nudges, and so on), and a frozen picture took four minutes to climb the ladder instead of one
  and a half (measured on 2026-09-24: 62 s down to 21 s outside a seek, 242 s down to 96 s during one).
- **During a seek, patience follows what there is to decode** (`seekingPatienceMs`). A seek into the
  middle of a group of pictures decodes from the previous keyframe: nine seconds of 4K before reaching
  the target on one film, more than a second and a half on an iPhone and on a PC alike. Pushed at 1.5 s,
  the seek restarted from the keyframe, again and again ("one second of playback for two of loading",
  2026-09-22). The media under the playhead starts at the keyframe decoding restarts from, so the
  patience is 1.5 s plus half a second per second between the start of that range and the playhead,
  capped at 6 s. The flat 6 s that preceded it left a seek 2.8 s after a keyframe frozen for six seconds
  under Safari before the push freed it at once (2026-09-24, twice on a Mac, once on an iPhone). A range
  that starts far behind keeps the ceiling: the real keyframe is unknown.
- **At the opening, the first push comes sooner.** An opening frozen on the instant where it was placed
  does not free itself on Safari: 61 openings from the start out of 186 on iPhone, pushed after 1.5 s
  (record read on 2026-10-10), each one a "second loading". The push frees them every time, so the first
  one comes after 400 ms, only while the first picture is still owed (`awaitingFirstPicture`: within 1 s
  of where the film opened) and only at the edge of the media: a resume placed far behind its keyframe
  is really decoding, and pushing it would restart that decoding. Later pushes keep the ordinary delay,
  so that a slow device that is really decoding does not climb the ladder in a second.
- **And once, sooner still**: the position is re-requested 100 ms after the opening landing if nothing
  moved (`armOpeningReassert`, once per source, on its own timer since the watchdog only passes every
  250 ms). It is cancelled by a `playing` or `seeked` after the landing, and skipped on an element with
  `readyState` 3 or more that is no longer seeking: delayed by main-thread work, the 100 ms timer fell
  283 to 348 ms after the landing, in the same instant as Safari's `playing`, and the re-requested step
  restarted the seek and froze the element again (iPhone, 2026-10-10). For the same reason the 400 ms
  push leaves an element that has just fired `playing` 600 ms to show its first picture, and that push
  is then armed exactly at the end of the grace (`armOpeningGracePush`) instead of waiting for the next
  watchdog pass: frozen starts were pushed 750 ms after `playing` in the median instead of the 600
  intended (43 frozen starts read on 2026-10-26). A healthy start shows its picture 250 ms after
  `playing` (450 ms for nine in ten).

**The opening hold** (`OpeningStartHold`, `src/engine/mseStartHold.ts`, 2026-10-26). The finding, in
production records: 57 starts from zero out of 377 froze just after starting, against 0 resumes out of
221; 69 % on iPhone when the video starts in Dolby Vision (`dvh1`), about 12 % on iPhone otherwise, 5 %
on Safari for Mac, 17 % elsewhere. The steps always said the same thing: the host calls `play()` as soon
as the source is attached, before any media; the first fragment arrives, its first picture at 0.21 s;
the landing places the playhead at 0.25 s **while the element is already playing**; `playing` arrives
and the clock does not move until the opening push frees it 750 to 1000 ms later. A resume never
freezes: its playhead is placed before the start, and Safari decodes up to the target before announcing
`playing`. The remuxer's bytes were checked on the real file and are not involved.

So, for an opening from the beginning that owes a start, the playhead lands **with the element
stopped**, and the host calls `play()` only once the landing seek is over and a picture is decoded under
the playhead. The start then looks like that of a resume.

- The host awaits `openingHold()` before calling `play()`. It returns null when nothing is held (a
  resume, an opening with `startPaused`, a start already allowed), and then nothing changes for the host.
- Released when the playhead is on playable media, the element is not seeking and `readyState` is at
  least 2 (checked after every append and on `seeked`, `loadeddata`, `canplay`, `play`), or when
  `requestVideoFrameCallback` presents a picture outside a seek (a help, never a condition), or when the
  element turns out to be already playing.
- Bounded in time on both sides: 1 s after the playhead is on media (`START_HOLD_LANDED_MS`; the push
  that freed the old freeze arrived 750 to 1000 ms after the landing, so a second never costs more than
  the freeze did) and 15 s after opening whatever happens (`START_HOLD_MAX_MS`, the same window in which
  the guard still insists on starting a film). An event that never comes never leaves the film stopped:
  the start becomes the earlier one, the 100 ms re-request is armed again, and the frozen-clock pushes
  remain the net.
- While the hold lasts, the guard does not restart the element (`mediaArrived`) and the opening
  re-request is not armed: either would start the seek the hold is waiting for. A destroyed source
  resolves the promise all the same; a wait nobody lifts is an endless loading.

**The recovery ladder** (`recover` → `escalate` in `src/engine/mseRecoveryLadder.ts`; `handOver` in
`src/engine/mseSource.ts`). Every kind of stall climbs the same rungs, and no rung is ever a dead end:

1. **Seek to the same position again**, buffers cleared and re-read: **three times** at one spot
   (within 1 s of the previous target) within 5 s (`MAX_RECOVERY_ATTEMPTS`, `RECOVERY_WINDOW_MS`).
   Without a limit, a target the file cannot serve (an index pointing where the media is not) turns a
   recovery into a loop that seeks, fails to arrive, and seeks again as fast as it can.
2. **The next indexed keyframe** past the playhead (`Remuxer.keyframeAfter`, at least 0.5 s on so that a
   playhead standing on a keyframe does not pick that same one), 0.1 s inside its group
   (`NEXT_KEYFRAME_MARGIN`), and not within the last second of the film. The same position re-read is
   the same group of pictures decoded the same way; the next group has not been touched, and a viewer
   loses a few seconds rather than the film. It counts as the first of three attempts at the new spot.
   A file with no index has no such rung.
3. **Hand over to the host** (`handOver`, once): `stuck` is set, the position to resume from is kept,
   and the engine calls `onError("lecture bloquée à … s après … reprises …", "playback")`. From then on
   `lost` is true and `position` returns the kept position, which can be a seek's target rather than
   the playhead. The watchdog stands down, and a second error from the same source is not reported: it
   would start a second rebuild on top of the first.

Each rung is climbed once until the clock has **really played for 3 s** (`PLAYED_TO_CLEAR_SECONDS`):
forward ticks under 0.6 s between two watchdog passes, not seeking, and, since 2026-11-18, with media
under the playhead. A clock running on nothing used to count its three seconds, the very delay after
which a runaway playhead is declared, so every such recovery reset the ladder and it never reached the
next keyframe or the handover. **Eight attempts without playback** (`MAX_UNPLAYED_ATTEMPTS`) climb it
anyway, however they are spaced: the 5 s window is right for a spot that fails again a minute later and
wrong for one that fails every six seconds for ever.

Two latches this replaced (2026-09-22, a "-10 s" that froze a film for nineteen seconds): the 5 s window
was refreshed by *abandoned* calls too, and the watchdog calls every 250 ms, so the window never expired
and every call after the third gave up; and the frozen clock was left alone for good after its third
nudge. The window is now measured from the last attempt that went ahead.

The abandon of a rung is traced rather than shown: the remuxer's own index back-up regularly lands a
position a moment after the source has given up on it, and a banner announced a failure to a viewer
whose film was about to carry on.

**Refused appends and decode errors.**

- A refused append, or a seek that lands on a buffer operation the browser declines, has lost nothing
  that cannot be read again: it is retried from the playhead through the ladder, traced and not shown.
  Only a run of them is a fault: the first three in a row are retried (`MAX_APPEND_FAILURES`; any
  accepted append resets the count), and at the fourth, or as soon as the ladder has nothing left, the
  engine calls `onError` with the error's
  name and message and the element's state, `"network"` if the failure was the network's and
  `"playback"` otherwise. Declaring playback over on the first one is what turned "one seek too many"
  into a dead player.
- **A source the platform has taken back is lost for good, even reopened** (`sourceGone`, 2026-12-24). When its
  video process stops, WebKit reloads the element: source closed, buffers removed, playhead at zero, no error, then the
  *same* source reopened, empty. Read as "open", the loss was forgotten. The engine now stops every recovery of its own and tells the
  host once (`announceLoss`, paused or not), with the position that was playing or the seek being served. `reclaimed` says that no decode error
  was involved: the host rebuilds in place, without skipping a passage. A page in the background waits for its return.
- A decode error reaches the engine second-hand. The element fires `error` (and often the MediaSource
  closes), the next appends are refused, and the run above ends in `onError`. The element's `error`
  event and the source's `sourceclose` are both listened to, first of all to **record the moment**
  (`LossRecord.noteLoss`): by the time an append is refused, the buffers are detached and unreadable.
  Once the film has played, an element in error is a loss by itself (`onElementError`, 2026-12-28): Firefox and Chromium keep the source
  open, and with the rest already loaded no append followed, so the picture stayed frozen without a word.
- **What the record of a loss carries** (`lossReport()`, `src/engine/mseLossRecord.ts`), purely
  informative: the element and source state taken at the first signal (position, `readyState`,
  `networkState`, `seeking`, the MediaSource state, both buffers near the playhead, lead, time since the
  last append); both buffers' ranges after the last successful append or removal, taken then because
  they cannot be read once the source is closed; the element's frame counts and `MediaError`; the last
  video fragment sent and the fragment that contains the playhead (sequence number, dts, pts, from the
  48 most recent since the last clear); and the last twenty seconds of the trace. It exists because
  three "Media failed to decode" on an iPhone 12 (a 4K film, 2026-09-23) left only their reason, with
  nothing to say whether the engine's own data was involved, and a later one (2026-10-14) left only
  "unreadable (source closed)". Every fact is read under its own guard: one read that throws loses that
  fact, never the others, and never the line.
- **Opening failures are errors, not hangs.** `sourceopen` is awaited for 15 s at most
  (`SOURCE_OPEN_TIMEOUT_MS`): it never arrives when the element was taken over in the meantime (another
  source set on it, a page sent to the background that empties it), and the opening used to wait for
  ever with no error to show and no rebuild to attempt. `addSourceBuffer` and the init appends can fail
  too (a browser can claim a codec through `isTypeSupported` and refuse it there); in each case the
  half-open source is destroyed and the error that names why is thrown to the caller of
  `MseSource.attach`.

**The platform closing the source** (`lost`). iOS reclaims media resources when a page goes to the
background, and a MediaSource it has closed cannot be reopened: every buffer on it is gone with it.
There is nothing to repair; this is a pipeline to rebuild at the current position, not a failure to
report to the viewer.

- `lost` is true when the MediaSource's `readyState` is `"closed"` or when the source has handed over
  (`stuck`), and false once the source is destroyed. The same answer fits both: build again at
  `position`.
- The engine has nobody to tell while no append fails: a paused or backgrounded page appends nothing.
  The host therefore also **reads `lost` when the page returns to the foreground**.
- Housekeeping never throws on a source being lost: `trimBehind` returns on a closed source, and guards
  against a source that still says `"open"` while iOS has already removed its buffers (2026-11-12, a
  film resumed after 38 minutes in the background): reading `buffered` on such a buffer throws
  `InvalidStateError`, which used to surface as a browser error for a failure the rebuild was already
  repairing.

**What the host must do.** The engine never rebuilds itself and never chooses another player; it reports
and stops. On `onError`, or on finding `lost` true:

1. Read `position` (and `lossReport()` if it keeps a record), then `destroy()` the playback.
2. Open a new pipeline on the same element at that position, paused if the viewer had paused: a rebuild
   must not restart a film that was stopped (`startPaused`).
3. Bound it. A rebuild that fails again at once is a loop. The bound the engine was written against is
   three rebuilds in three minutes: three losses an hour apart are not the failure the limit exists to
   stop, and a budget that never decays makes a two-hour film exhaust it by accident.
4. If the same place has just failed twice, reopen at `nextKeyframeAfter(position)` instead (the same
   computation as the ladder's keyframe step). A damaged picture in the file decodes badly on every
   pass, and the next group does not depend on it (investigation of 2026-11-17).
5. Past the budget, or if reopening fails, hand playback to its own player.
6. For `"network"`, wait for the network instead of giving up on the path: every other path needs the
   same network.

The Jellyfin bridge does exactly this (`plugin/web/src/bridge.ts` in the plugin, functions `rebuild`,
`reopen`, `checkAfterReturn`, `handOver`): at most 3 reopenings in a sliding window of 3 minutes; two
losses within 2 s of each other reopen at the next keyframe; a reopening waits for `online` when the
browser says it is offline; on returning to the foreground it reads `lost` at once and again 400 ms
later, because the closure sometimes arrives just behind the event. A source that was lost can leave the
element's clock at zero, so the bridge falls back to the last position it saw play. Past the budget it
raises a playback error to jellyfin-web (`mediadecodeerror`, or `network`), which renegotiates the
stream and plays it with its own player, transcoded by the server. See also
[The host contract](#the-host-contract) and [Known limitations](#known-limitations).

## Known limitations

| Limitation | Detail |
|---|---|
| **No adaptive bitrate** | The file is read as it is, at its original bitrate. The engine measures what the link delivers and can say that a slow opening is the link's doing (`src/support/slowLink.ts`), but it makes no lighter version itself: it can only move to one the host asks a server for ([Changing the source while the film plays](#changing-the-source-while-the-film-plays)). Without that, a link too slow for the file is the host's to handle (the Jellyfin bridge leaves the file to the regular player when a bitrate cap is below the file's) |
| **The picture is never decoded here** | Video is copied into the fragmented MP4 and decoded by the browser. A video codec the browser does not decode, or one the remux does not write (anything but H.264, HEVC, AV1 and VP9), is refused at the probe, by name, for the host to hand to another player |
| **Dolby Vision without an HDR10 base layer is refused** | Profile 5 has no standard base: played as plain HEVC its colours would be wrong |
| **TrueHD is decoded here, its objects are not rendered** | FFmpeg's decoder compiled to WebAssembly (FFmpeg 7.1.6), run in a worker (`truehd/truehdWorker.mjs`; on the main thread in quarter-second batches with a yield between them when no worker can be created, see [The WebAssembly decoders](#the-webassembly-decoders)), re-encoded like DTS. Validated against `ffmpeg astats` to 0.01 dB on every channel; at most 88 ms of silence after a seek. Atmos and DTS:X objects are not rendered: the channel bed is |
| **Decoded sound is re-encoded, with loss** | A track the browser does not take is decoded and encoded again (AAC or Opus, whichever the browser's encoder produces). 5.1 stays 5.1; 7.1 is kept where the encoder produces eight channels and folded to 5.1 elsewhere (always on Apple systems) |
| **Some audio has no path** | MP2 tracks, a Vorbis track the browser does not decode (or in 3.0 or 5.1 on WebKit), a PCM track whose channel layout is not certain, and an Opus track of more than two channels where it cannot be copied (WebKit, or a browser that refuses Opus in a MediaSource): the order in which Apple's decoder returns multichannel Opus was never measured, and these tracks are refused rather than betting on where the voices land |
| **False keyframes cost one seek in eighty** | On the affected file only; a few seconds of frames nobody sees are re-read (see [The remux pipeline](#the-remux-pipeline)) |
| **ASS/SSA without styling, unless the host asks** | Dialogue only by default, see [Subtitles in the engine](#subtitles-in-the-engine); styled by the separate `ass` entry ([`STYLED-SUBTITLES.md`](STYLED-SUBTITLES.md)) |
| **Image subtitles: PGS and VobSub in Matroska only** | DVB is neither listed nor drawn. They are drawn only for a host that asks, see [Image subtitles](#image-subtitles) |
| **Fragmented MP4/MOV** | Read at the length seen on opening. No seeking without a usable index; one `sidx` per segment, beyond four, is not one. Encrypted files are refused. Only the first media edit is followed, in ordinary files too |
| **An ordinary MP4's index is read whole** | `moov` lists every sample, 2 to 14 MB on a feature film, fetched before the first frame: what a `<video>` given the URL reads too. Matroska's header and index are 0.2 MB |
| **FLAC is carried where it is taken, decoded here where it is not** | Chrome and Firefox accept FLAC in a MediaSource and get it untouched. Safari refuses it, and it is decoded by libFLAC compiled to WebAssembly (`@wasm-audio-decoders/flac`, `flacOpener` in `src/engine/ownAudio.ts`) and re-encoded like DTS. Verified against `ffmpeg astats` on 24-bit stereo, 16-bit mono and 24-bit 5.1 tracks: every channel within 0.05 dB, dialogue in the centre |
| **A change of audio track rebuilds the player** | At the same position, directly on the new track. Refused during the film on a file without an index, where the rebuild would restart from the beginning |
| **A file without an index cannot be seeked** | It plays from its start; see [Seek lifecycle](#seek-lifecycle) |
| **One player per page** | The host settings, the trace and the diagnosis counters are module-wide: the engine assumes a single playback at a time |
| **Externally drawn subtitles are not aligned** | The picture is late on the file's clock by the presentation delay (about 0.2 s on HEVC). The engine's own lines carry it; a renderer the host does not control (jellyfin-web's ASS and PGS renderers) leads the picture by that much. The engine's own styled renderer subtracts `presentationDelay` |
| **A pathological file is the normal case** | Six-audio-track files mixing FLAC / AC-3 / DTS / TrueHD at 1, 6 and 8 channels, 24-bit FLAC, mono defaults, Dolby Vision 4K. Test engine changes against a file like that before believing them |

---

## File map

Everything is under `src/`. `src/index.ts` is the public entry point: what a host may import.

### The remux path

| File | Role |
|---|---|
| `engine/byteSource.ts` | HTTP range reads, cache, in-memory windows; retries, and the network's silence under a request |
| `engine/rememberedHeaders.ts` | The recently parsed headers by file, oldest forgotten first, shared by `parseMatroska` and `parseMp4` |
| `engine/ebml.ts`, `engine/matroskaIds.ts` | The EBML format, headers and identifiers |
| `engine/matroska.ts` | Header, tracks, index; cluster lookup by time |
| `engine/sampleReader.ts` | Raw samples, in decode order |
| `engine/unreadableZone.ts` | The named refusal for a stretch of the file that cannot be parsed, see [Unreadable stretches in a file](#unreadable-stretches-in-a-file) |
| `engine/mp4Demux.ts` | MP4 input: track descriptions and ordinary sample tables |
| `engine/fmp4File.ts`, `engine/fmp4Index.ts`, `engine/fmp4Boxes.ts` | Fragmented MP4 input, loaded on demand: sample reader, `sidx` and `mfra`, bounded box reading |
| `engine/mediaFile.ts` | The one door: container detection, header, sample reader |
| `engine/decodeOrder.ts` | Decode-time and duration reconstruction |
| `engine/mp4Boxes.ts` | Byte-level primitives for writing MP4 boxes |
| `engine/mp4Muxer.ts` | The initialisation segment and the media segments, one track per segment |
| `engine/mp4SampleEntries.ts` | The boxes that tell a player how to decode: video records copied, audio descriptions built |
| `engine/codecConfig.ts` | Codec strings, and what a keyframe actually is |
| `engine/vp9Config.ts` | VP9: the `vpcC` and codec string, read from the first keyframe (`completeVp9Config` in `mediaFile.ts`) |
| `engine/remuxer.ts` | The core: segments, fragments, subtitles, audio tracks |
| `engine/remuxPlayback.ts` | Assembly: a file in, a playing `<video>` out |
| `engine/pathSelector.ts` | Which path, and why |

### Delivery to the element

| File | Role |
|---|---|
| `engine/mseSupport.ts` | What the browser accepts, asked at runtime |
| `engine/bufferQueue.ts` | One operation at a time per buffer |
| `engine/playbackGuard.ts` | The element's clock: pause, resume, landing, resumed start |
| `engine/mseSource.ts` | MediaSource, buffers, filling, seeks, recovery |
| `engine/mseRecoveryLadder.ts`, `engine/mseFrozenClock.ts` | The recovery ladder; the frozen clock and the opening re-request |
| `engine/mseBufferPlanner.ts`, `engine/mseZoneHold.ts`, `engine/mseLossRecord.ts` | Fill target and byte budget; an unreadable zone; what a `rebuild` line carries |
| `engine/mseTuning.ts`, `engine/mseSpans.ts`, `engine/mseTypes.ts` | The source's constants, range formatting, and the types promised to the host |
| `engine/mseStartHold.ts` | An opening from the start lands with the element stopped and `play()` waits for a decoded picture under the head (`OpeningStartHold`: such starts froze just after starting, a resume never did); bounded both ways, never leaves the film stopped |
| `engine/fragmentProbe.ts` | A fragment's `mfhd` number, first dts/pts and offset read from its own header, for `lastFragment`/`headFragment` on incident lines; never throws, log only |
| `engine/bufferBudget.ts` | The fill target in bytes, per engine (WebKit's per-buffer cap) |
| `engine/fluidPolicy.ts`, `engine/fluidSwitch.ts`, `engine/lighter.ts` | A lighter version on a slow link: when, how, and at what bitrate |
| `engine/dualReader.ts`, `engine/segmentReader.ts`, `engine/mseJoin.ts` | Two sources behind one reader, and where they meet |
| `engine/lightSession.ts`, `engine/lightSegments.ts` | The server's fMP4 HLS segments, read and rewritten track by track |
| `engine/timeRanges.ts` | The buffered range that holds an instant, strict or with a tenth of a second of slack, written once |
| `engine/seekLifecycle.ts`, `engine/seekArrival.ts` | A seek's state, and the two rules of arrival, see [Seek lifecycle](#seek-lifecycle) |
| `engine/memoryReserve.ts` | The lead reserve in memory |
| `types/managed-media-source.d.ts` | Types for `ManagedMediaSource`, Apple's MediaSource variant, not yet in the DOM library |

### Audio

| File | Role |
|---|---|
| `engine/audioTranscode.ts` | Audio decoding and re-encoding: the transcoder, the plan the browser's encoder accepts, folding and channel order |
| `engine/softwareAudio.ts` | The decoded track as the transcoder reads it, whichever decoder produced it |
| `engine/audioDemux.ts` | The audio packet reader, on the container reader that already serves the picture |
| `engine/pcmAudio.ts` | PCM: which tracks are read, how an MP4 or a MOV describes them, blocks of equal size |
| `engine/vorbisAudio.ts` | Vorbis: whether this browser decodes it, and how its decoder has to be fed |
| `engine/ownAudio.ts` | Which decoder opens a track (FFmpeg module, libFLAC's `flacOpener`, a plain conversion for PCM, the browser's `AudioDecoder`) |
| `engine/audioLeadGap.ts` | Sound that starts after the picture, and the silence that fills the gap, see [Sound that starts after the picture](#sound-that-starts-after-the-picture) |
| `engine/aacConfig.ts` | What an AAC configuration says (a PCE read in full) and the one decision taken from it (`aacPlan`): rewrite, copy or decode |
| `engine/aacPceProbe.ts` | Whether this browser takes an AAC with a PCE as it is in a MediaSource, asked once by a real append, the answer kept |
| `engine/copyRefusal.ts` | A track copied as it is that the browser refuses before the first picture: remembered, then decoded at the reopening |
| `engine/flacHeader.ts` | The stream header libFLAC is given: `fLaC` and STREAMINFO, nothing else of the track's private data |
| `engine/dialogueEnhance.ts` | Dialogue enhancement, applied in the re-encoding chain on the delivered channels |
| `engine/truehd/truehdAudio.ts` | A TrueHD/MLP track decoded here, in the shape of any decoded track: block reading, batches, pre-roll |
| `engine/truehd/truehdDecoder.ts`, `engine/truehd/truehdWorker.mjs`, `engine/truehd/truehdCore.ts` | TrueHD: the worker and its fallback, the batch decode both share, the main-thread decoder |
| `engine/truehd/truehdWorker.d.mts` | Types of `truehdWorker.mjs`, which is JavaScript because the worker runs it as it is |
| `engine/truehd/truehd-wasm.mjs`, `engine/truehd/truehd-wasm.d.mts` | FFmpeg's TrueHD/MLP decoder compiled to WebAssembly (generated), and its types |
| `engine/ac3dts/ac3dtsCore.ts` | FFmpeg's AC-3, E-AC3 and DTS decoders on the thread that calls them: main-thread fallback, Node tests and benches |
| `engine/ac3dts/ac3dts-wasm.mjs`, `engine/ac3dts/ac3dts-wasm.d.mts` | Those decoders compiled to WebAssembly (generated), and their types |
| `engine/aac/aacCore.ts`, `engine/aac/aacWasmAudio.ts` | FFmpeg's AAC decoder in WebAssembly, the twin of `truehdCore.ts`, and the track it opens (an AAC with a PCE) |
| `engine/aac/aac-wasm.mjs`, `engine/aac/aac-wasm.d.mts` | That decoder compiled to WebAssembly (generated), and its types |
| `engine/lumenFacts.ts` | Which decoder and thread the decoded sound used, and the page's decoder counts; loaded without the decoders |
| `engine/decoderWarmup.ts` | Warming the audio decoders before a press, in a module of its own so that importing it pulls no decoder into a host's server build |

### Subtitles, tracks, capabilities

| File | Role |
|---|---|
| `engine/externalSubtitles.ts` | Subtitle files alongside: fetching, parsing, lookup by time |
| `engine/subtitleMarkup.ts` | Markup stripping, for internal tracks **and** files; text of a subtitle block (`subtitleText`); simultaneous lines |
| `engine/imageSubtitles.ts` | The layer that draws PGS and VobSub over the video |
| `engine/pgs/` | Their decoding: `decode.ts` (PGS), `vobsub.ts`, `blocks.ts` (which picture at this instant), `place.ts` (where, how large) |
| `engine/thriftySource.ts` | The same file read in small pieces, for a block read alone |
| `engine/playerTrack.ts` | A track as the host sees it (`PlayerTrack`), read from the container |
| `support/trackPreferences.ts` | Language comparison, forced, description and commentary tracks, the ranking of audio tracks, the subtitle modes |
| `engine/capabilities.ts` | What the device accepts, measured |
| `engine/browserEngine.ts` | The user-agent questions the engine asks (Chromium, Gecko, Apple system, Opus copy), each with its exact text |
| `support/webkitEngine.ts` | `isWebKitEngine`: the browser engine, when that is the question (not "does it play HLS natively") |
| `engine/hdrDisplay.ts` | Whether the screen shows HDR, and the light cap Chrome needs on one that does not (`hdrLightCap`) |
| `engine/decodingInfo.ts` | `mediaCapabilities.decodingInfo` for the opened file, measured only (`mcSmooth`/`mcEfficient`) |

### Support and host

| File | Role |
|---|---|
| `index.ts` | The public API: what a host may import, kept small on purpose |
| `host.ts` | What the engine asks of its host (`configureHost`): request headers, the expired session, a link shaper, the build name |
| `engine/trace.ts` | A timestamped, bounded record of what the player did while opening a file |
| `engine/playbackDiagnosis.ts` | What holds the supply back, measured per stage: the network, the computation or the decoder |
| `engine/playerWarning.ts` | What the pipeline tells the viewer while the film goes on, as a code, the detail going to the log |
| `support/slowLink.ts` | Whether a slow opening is the link's doing, from what the link really delivered; measure only, never throws |
| `support/networkTrouble.ts` | The notification that a request failed and is being retried, or that the link is alive again |
| `support/networkOutage.ts` | The bound of an outage during playback: 48 s (`NETWORK_OUTAGE_GIVE_UP_MS`) |
| `support/headerWarmup.ts` | A file's header and index read ahead of the press, while its page is on screen |
| `support/servedModule.ts` | A decoder loaded on the main thread from the address the worker gets, whatever type the server gives it |
| `support/coverage.ts` | What chunks kept on the device cover, read from the file's index without reading a picture |

---

## Where the code comments point

The engine was extracted from Laterna, and its comments still cite two of Laterna's documents by section
number: its decision record (`DECISIONS.md §N`, also written `DECISIONS §N`) and its technical reference
(`DOC-TECH`). Neither document ships with the engine. This table says what each cited section decides and
where this document covers it.

| Reference in the code | What it decides | Section of this document |
|---|---|---|
| `DECISIONS §3` | Which audio track opens: language asked for, then what the path carries, then delivered channels, then copy over re-encode, then the default flag, then file order; chosen before the pipeline is built | [Track selection](#track-selection) |
| `DECISIONS.md §62`, `DECISIONS §62` | An AAC whose layout is a PCE: rewritten and copied without loss when the PCE matches a standard configuration, copied as it is where the browser proved it takes one, decoded and re-encoded in the measured channel order otherwise | [Audio](#audio) |
| `DECISIONS.md §66` | Opus is copied as it is where the browser accepts it in a MediaSource, never on WebKit; elsewhere mono and stereo are decoded and re-encoded, multichannel is refused | [Audio](#audio) |
| `DECISIONS §68` | Dialogue enhancement lives in the re-encoding chain, on the delivered channels, and the voice never depends on the background | [Audio](#audio) |
| `DECISIONS.md §70` | Laterna only: subtitles generated on request. The engine keeps one consequence, a single cue lookup (`cueTextAt`) and a track built from cues in memory (`fromCues`) | [Subtitles in the engine](#subtitles-in-the-engine) |
| `DECISIONS.md §77`, `DECISIONS §77` | A slow connection is named as the cause only when measured: what the link really delivered during the wait, against what the file needs | [Known limitations](#known-limitations) |
| `DECISIONS.md §78` | Laterna only for its main rule (a slow link switches by itself to a lighter version). The engine keeps the part that tells an outage from slowness: the notification that a request is being retried | [The host contract](#the-host-contract) |
| `DECISIONS.md §87` | Laterna only for the display (a second subtitle drawn above the main one). The engine keeps the `track` argument of `subtitleAt`, which reads another track from the lines already held | [Subtitles in the engine](#subtitles-in-the-engine) |
| `DECISIONS.md §93` | An unreadable stretch in a file is detected at parsing and named, instead of ending the read in silence | [Unreadable stretches in a file](#unreadable-stretches-in-a-file) |
| `DECISIONS.md §97` | An outage during playback keeps the buffer and retries without counting, and is bounded: after 48 s of network silence under a request, the host is told | [Loss and rebuild](#loss-and-rebuild) |
| `DECISIONS.md §148` | Sound that starts more than 2 s after the picture is filled with silence, never skipped over | [Sound that starts after the picture](#sound-that-starts-after-the-picture) |
| `DECISIONS.md §197` | Decoded sound is read by the engine's own container reader and decoded by its own FFmpeg build, the only chain since a third-party demuxer was removed | [The WebAssembly decoders](#the-webassembly-decoders) |
| `DOC-TECH, « Channel order »` | A channel count without a known layout is raised to the next known count and folded by rule (L R C kept, the rest silent); channel order is measured, not reasoned | [Channel order: who converts, measured](#channel-order-who-converts-measured) |
| `DOC-TECH, « Audio delivery »` | The decoding worker is plain JavaScript copied as it is by the build and started from an inline module, verified on the build output | [The WebAssembly decoders](#the-webassembly-decoders) |
