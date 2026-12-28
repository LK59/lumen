# The Jellyfin web bridge

How Lumen becomes a player of the Jellyfin web client, and what that relies on.

The web client has no public interface for players. Everything below describes its internal behaviour, read in
the client shipped with Jellyfin 12.4.0 (`main.jellyfin.bundle.js` and `htmlVideoPlayer-plugin.*.chunk.js`) and
exercised on the versions listed at the end. The bridge checks each assumption at run time. When one does not
hold, it steps aside, says so in the browser console, and the web client plays as it does without Lumen.

## What the web client does

**It loads its plugins by name.** The list comes from `config.json` (`plugins`). For each name: if it exists in
`window`, `window[name]` must be a function (possibly async) returning the plugin class, which is constructed with
`{ events, playbackManager, ServerConnections, appSettings, ... }`. Otherwise the client imports its own file.
Apps that embed the web client add their names through `window.NativeShell.getPlugins()`.

**It picks a player by priority.** Plugins of type `mediaplayer` are sorted by ascending `priority`. For an item,
the first local player whose `canPlayMediaType(type)` and then `canPlayItem(item)` (when defined) return true is
used. The built-in video player (`htmlvideoplayer`) has priority 1 and no `canPlayItem`.

**It negotiates playback with the chosen player's profile.** It calls `player.getDeviceProfile(item)` (async),
then asks the server for `PlaybackInfo`. If the server accepts direct play, the address is
`Videos/{id}/stream.{container}?Static=true&mediaSourceId=...` and `playMethod` is `DirectPlay`; otherwise it is
a transcoding address. Then it calls `player.play(streamInfo)`.

**The video player sets the source in `setCurrentSrc(element, streamInfo)`:** hls.js for HLS, otherwise
`element.src = url` followed by `element.play()`. Before that, the same method prepares subtitles, the audio
track, and the state the rest of the player reads back.

**After a playback error it renegotiates** (`onPlaybackError`). If the server can transcode the file, it asks
again for `getDeviceProfile(item, { isRetry: true })` and for a stream with `EnableDirectPlay: false` (and, for a
local file, without copying the video), then calls `play` again.

**A seek** calls `player.currentTime(ms)` when `player.seekable()` returns true. **An audio track change** calls
`player.setAudioStreamIndex` if `canSetAudioStreamIndex()` returns true; otherwise it renegotiates the stream at
the current position with the wanted track and calls `play` again. **Progress** is reported to the server by the
playback manager, from the player's events (`timeupdate`, `pause`, `stopped`...) and from `currentTime()`.

## What the bridge does

A classic script (`lumen-jellyfin.js`), executed before the web client's own scripts.

1. **It announces itself.** It defines `window.lumenPlayer`. The name is added to the `plugins` list of
   `config.json` by the server plugin, as the file is served. The bridge does not go through `NativeShell`: its
   mere presence makes the web client believe an app embeds it, and it then asks that app for its device profile,
   its name and its fullscreen handling.
2. **It extends the built-in video player.** That class is exported nowhere and may not be loaded yet when the
   plugin is constructed. So the Lumen player is born empty, and grafts itself onto `htmlvideoplayer` the first
   time it is asked what it can play (its prototype is replaced and the constructor is replayed on the object).
   It has priority -1, and its `canPlayItem` only accepts video files of the library.
3. **It decides in `getDeviceProfile`.** It asks the engine, on the file itself (`probePlaybackPath`). The
   check is kept open and becomes the playback when the web client then opens the same file at the same position
   and on the same audio track; otherwise it is discarded. If the engine accepts, the profile announces direct play of everything and the server answers with
   the raw file. If it declines, the profile is the web client's own and everything happens as without Lumen.
   The verdict is kept for ten minutes.
4. **It replaces the source in `setCurrentSrc`.** The original method is called on an element with two gestures
   diverted: setting `src` does nothing, and `play()` opens Lumen on the real element. Everything else
   (interface, subtitles, volume, fullscreen, reporting) is the web client's code.
5. **Seeks** go through `playback.seek`, except to a position already loaded, where the bridge moves the element
   itself. **Audio track:** when the engine can carry every audio track of the file, `canSetAudioStreamIndex()`
   returns true and `setAudioStreamIndex` reopens the file on the wanted track, without asking the server. This is
   the rebuild the engine requires anyway. Otherwise it returns false and the web client renegotiates.
6. **It hands over.** A file declined at the check needs nothing: the regular player plays it. When the
   engine gives up during playback, the bridge first reopens the file at the same position, at most three times
   in three minutes. Past that, or at once when opening fails or the file has an unreadable stretch, it is a
   playback error for the web client, which renegotiates a transcode and resumes at the same position.

   When every recent loss came from the network, and "Lighter version on slow connections" is on, the bridge does
   two more things (`linkReturn.ts`):
   - **It announces a bitrate the link can hold.** The web client asks the player for `getMaxStreamingBitrate()`
     before its own setting: the bridge answers there with a share of the rate just received, for that negotiation only.
     The viewer's setting, in the browser's storage, is never written. Left alone, the web client asks again for the
     rate it measured when the film started.
   - **It takes the film back.** After one minute, two `Range` probes of the file ten seconds apart (3 seconds and 32 MB
     at most each) must both show 1.3 times the file's bitrate. The file is then opened 5 to 25 seconds ahead while the
     transcode plays, and its first stretch is read in advance (the probe's `prepare` option,
     [engine side](../lumen-core/docs/ENGINE.md#opening-ahead-of-time)). The return goes ahead one second early when all of it
     is in memory, at the chosen second when half of it is; two seconds later with less than that, it is given up. A pause, a
     seek, or a transcode down to six seconds of buffer cancels it and cuts its requests. The bridge
     has the web client renegotiate with the audio track unchanged, the one call that
     neither writes the quality setting nor measures the link again. A film handed over again within ten minutes doubles
     the wait, up to ten minutes. No return while paused, seeking, in picture-in-picture, in iOS full screen, on AirPlay,
     in a hidden page, or in the last two minutes; never when the file or a decoder was the cause. If a function of the
     web client this relies on is missing, nothing happens and the regular player keeps the film.

7. **It watches the link** when "Lighter version on slow connections" is on. The probe is opened with `fluid: true`
   and a `FluidSwitch` runs beside the playback ([engine side](../lumen-core/docs/ENGINE.md#changing-the-source-while-the-film-plays)).
   The bridge brings only the negotiation (`lighter.ts`): a `PlaybackInfo` request of its own, with a profile that
   accepts H.264 in SDR and the audio codec already playing (stereo AAC below 1.5 Mb/s, where the bridge also lowers the
   audio bitrate in the address the server returns: no profile setting decides it), then `DELETE /Videos/ActiveEncodings` for that session alone.
   Jellyfin sends the playlist uncompressed, 1.4 MB for a two-hour film: 23 s of frozen picture at 0.5 Mb/s before the first segment. The
   plugin compresses it on the way out (`PlaylistMiddleware.cs`, 20 KB), only for the addresses the bridge marks with `LumenLighter`.
   The web client is told nothing: same element, same clock, so its subtitles, position and reports carry on. In Safari the
   sound may have to change codec, which takes a short cut where the element's own clock reads 0: `clock.ts` answers the web client
   with the engine's position, so progress reports and relative seeks never start from the beginning.
   The "Playback Info" panel says which version is on screen, its real bitrate, and what comes next (`lighterStats`).

It also measures every playback it is chosen for, whether Lumen or the regular player does the playing, and
sends the result to the plugin when its playback log is on.

## Design choices

- **Subtitles are the web client's own.** For a file in direct play, the server extracts the requested track and
  the web client displays it. The engine can read the file's subtitles itself; wiring that in would remove this
  last use of ffmpeg, at the cost of a second subtitle display to maintain.
- **Text subtitles are shifted to match the picture.** The remux puts the picture on the element's clock with a
  fixed delay relative to the file's clock (frames are reordered before display: about 0.2 s). Subtitles the web
  client receives from the server are timed on the file's clock. The bridge therefore shifts each cue placed in a
  browser text track by that delay. ASS and PGS subtitles are drawn by the web client's own renderers on their
  own clock, and keep that lead.
- **A server that refuses the file is not a missing network.** The engine cannot tell the two apart and waits
  for the network to come back. The bridge is told of each refusal (`rangeRefused`) and hands over to the web
  client at the fourth refusal in a row, since the web client can transcode. A real outage keeps the engine's
  patience (48 seconds), after which the bridge reopens the file once the network is back.
- **The audio track Jellyfin designates** is found by its rank among the file's audio streams. Jellyfin's stream
  indexes and the container's track numbers do not match.
- **The audio codec does not change with the source.** Safari does not survive a codec change in a live buffer; when
  the link leaves no choice, the engine rebuilds the source instead. At low
  bitrates the server caps audio at 448 kb/s and would re-encode an E-AC-3 track at 640: the bridge raises that cap in the
  address it was given and takes the difference from the picture.
- **The token** is sent as a header (`Authorization: MediaBrowser Token="..."`) on every request, and never put
  in the address.

## What the server plugin does

No media processing: it delivers the script and announces it to the web client. See
[`plugin/README.md`](../plugin/README.md#what-the-server-plugin-does).

## Jellyfin versions

The bridge and the plugin were run on a fresh server of each version, with the same scenario (playback, seek,
audio track, subtitles, resume, declined file): **10.10.7, 10.11.11, 12.0, 12.2 and 12.4**. A single assembly,
built for 10.10 (.NET 8), loads on all of them: what the plugin asks of the server has not changed shape, and a
.NET 8 assembly runs on the later runtimes. Versions before 10.10 have not been tried.

## Under a strict Content Security Policy

Decoding audio needs `worker-src blob:` and `script-src 'wasm-unsafe-eval'`. Without them (tried with a policy
that only allows the server's own origin), the engine declines the files whose audio must be decoded, with a
named reason, and the web client plays them. Files whose audio can be copied are still played by Lumen.
