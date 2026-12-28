// La version allégée demandée au serveur Jellyfin quand le lien ne porte plus le fichier — et rien qui touche à jellyfin-web.
import type { FluidLive } from "../../../lumen-core/src/index";
import type { JellyfinMediaStream } from "./rules";

export interface LightAsk {
  server: string;
  token: string;
  userId: string;
  itemId: string;
  mediaSourceId: string;
  /** L'index Jellyfin de la piste son qui joue ; `null` : celle du serveur. */
  audioIndex: number | null;
  streams: JellyfinMediaStream[] | undefined;
  targetBps: number;
  maxWidth: number;
  /** Sous 1,5 Mb/s : le débit d'un son AAC stéréo, au lieu de celui qui joue. `null` : le son garde son codec. */
  audioBps: number | null;
  atSeconds: number;
  sound: { codec: string; copied: boolean } | null;
  /** Ce navigateur ne supporte pas qu'un tampon change de codec de son (Safari). */
  soundFixed: boolean;
}

/** Le son qui joue ne tient pas dans ce débit, et ce navigateur n'en accepterait pas d'autre en route : l'AAC est à demander à part. */
export class SoundTooHeavy extends Error {}

/** Ce qu'on accepte de recevoir : une image H.264 SDR, et le son dans le codec qui joue déjà — ou en AAC stéréo, aux petits débits. */
export function lightProfile({ targetBps, maxWidth, audioBps, sound }: Pick<LightAsk, "targetBps" | "maxWidth" | "audioBps" | "sound">) {
  const audio =
    audioBps !== null ? { AudioCodec: "aac", MaxAudioChannels: "2" } : { AudioCodec: sound?.codec ?? "aac", MaxAudioChannels: sound?.copied ? "8" : "6" };
  return {
    MaxStreamingBitrate: targetBps,
    DirectPlayProfiles: [],
    TranscodingProfiles: [
      { Container: "mp4", Type: "Video", VideoCodec: "h264", Protocol: "hls", Context: "Streaming", ...audio },
    ],
    CodecProfiles: [
      {
        Type: "Video",
        Codec: "h264",
        Conditions: [
          { Condition: "EqualsAny", Property: "VideoRangeType", Value: "SDR", IsRequired: false },
          { Condition: "LessThanEqual", Property: "VideoBitDepth", Value: "8", IsRequired: false },
          { Condition: "LessThanEqual", Property: "Width", Value: String(maxWidth), IsRequired: false },
          { Condition: "NotEquals", Property: "IsInterlaced", Value: "true", IsRequired: false },
        ],
      },
      // Sans elle, une piste AAC 5.1 serait copiée au lieu d'être repliée.
      ...(audioBps !== null
        ? [{ Type: "VideoAudio", Codec: "aac", Conditions: [{ Condition: "LessThanEqual", Property: "AudioChannels", Value: "2", IsRequired: true }] }]
        : []),
    ],
    SubtitleProfiles: [{ Format: "vtt", Method: "External" }],
  };
}

/** Le son est copié s'il tient dans cette part du débit : au-delà, il ne resterait rien à l'image. */
const MAX_SOUND_SHARE = 0.6;
const MIN_VIDEO_BPS = 800_000;

/** L'adresse que le serveur a rendue, prête à être lue. Le jeton en sort : il part en en-tête, comme pour le fichier. */
export function lightAddress(server: string, transcodingUrl: string): URL {
  const url = new URL(server.replace(/\/+$/, "") + transcodingUrl);
  for (const name of [...url.searchParams.keys()]) if (/^api_?key$/i.test(name)) url.searchParams.delete(name);
  // Le serveur du plugin compresse les listes ainsi marquées (`PlaylistMiddleware`) ; Jellyfin recopie ce paramètre dans la suite.
  url.searchParams.set("LumenLighter", "1");
  return url;
}

/**
 * Faire copier le son : aux petits débits le serveur lui réserve 448 kb/s, et un E-AC3 à 640, que le lecteur copie, serait devenu
 * de l'AAC — un changement de codec que Safari ne supporte pas. Son plafond monte à celui de la piste, l'image rend la
 * différence. Faux : ce son pèse trop pour ce débit, le serveur le ré-encodera.
 */
export function keepSound(params: URLSearchParams, sourceBps: number | null | undefined, targetBps: number): boolean {
  const [video, cap] = [Number(params.get("VideoBitrate")), Number(params.get("AudioBitrate"))];
  if (!sourceBps || !cap || !video) return true;
  const wanted = Math.ceil(sourceBps * 1.05);
  if (wanted <= cap) return true;
  if (wanted > targetBps * MAX_SOUND_SHARE) return false;
  params.set("AudioBitrate", String(wanted));
  params.set("VideoBitrate", String(Math.max(MIN_VIDEO_BPS, video - (wanted - cap))));
  return true;
}

/**
 * L'inverse, sous 1,5 Mb/s : le serveur réserve 384 kb/s au son sur 1 Mb/s et 128 sur 0,35, sans réglage du profil pour en
 * décider. Ce qu'on lui retire va à l'image, le total ne bouge pas. Copie interdite : la piste d'origine passerait telle quelle.
 */
export function lowerSound(params: URLSearchParams, audioBps: number): void {
  const [video, audio] = [Number(params.get("VideoBitrate")), Number(params.get("AudioBitrate"))];
  if (!(video > 0) || !(audio > 0)) return;
  if (audio > audioBps) {
    params.set("AudioBitrate", String(audioBps));
    params.set("VideoBitrate", String(video + audio - audioBps));
  }
  params.set("AllowAudioStreamCopy", "false");
}

/** Demande la version allégée ; lève quand ce serveur ou ce compte n'en a pas. `stop` arrête son encodage, et lui seul. */
export async function negotiateLight(ask: LightAsk, signal: AbortSignal): Promise<{ manifestUrl: string; stop: () => void }> {
  const base = ask.server.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json", Authorization: `MediaBrowser Token="${ask.token}"` };
  const res = await fetch(`${base}/Items/${encodeURIComponent(ask.itemId)}/PlaybackInfo?userId=${encodeURIComponent(ask.userId)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      UserId: ask.userId,
      MediaSourceId: ask.mediaSourceId,
      MaxStreamingBitrate: ask.targetBps,
      StartTimeTicks: Math.floor(ask.atSeconds * 1e7),
      ...(ask.audioIndex === null ? {} : { AudioStreamIndex: ask.audioIndex }),
      // Les sous-titres restent ceux de jellyfin-web : même horloge, rien à incruster.
      SubtitleStreamIndex: -1,
      EnableDirectPlay: false,
      EnableDirectStream: false,
      AutoOpenLiveStream: false,
      DeviceProfile: lightProfile(ask),
    }),
    signal,
  });
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  const info = (await res.json()) as { PlaySessionId?: string; MediaSources?: { TranscodingUrl?: string }[] };
  const address = info.MediaSources?.[0]?.TranscodingUrl;
  if (!address) throw new Error("no lighter version for this file or this user");
  const url = lightAddress(base, address);
  if (ask.audioBps !== null) lowerSound(url.searchParams, ask.audioBps);
  else if (ask.sound?.copied) {
    const tracks = (ask.streams ?? []).filter((s) => s.Type === "Audio");
    const track = tracks.find((s) => s.Index === ask.audioIndex) ?? tracks[0];
    const kept = keepSound(url.searchParams, track?.BitRate, ask.targetBps);
    // Jellyfin ne sait pas ré-encoder en E-AC3 : il rendrait de l'AAC. L'AC-3, lui, reste de l'AC-3.
    if (ask.soundFixed && !kept && ask.sound.codec === "eac3") throw new SoundTooHeavy("sound too heavy for this bitrate");
  }
  const stop = () => {
    const [device, session] = [url.searchParams.get("DeviceId"), info.PlaySessionId ?? url.searchParams.get("PlaySessionId")];
    if (!device || !session) return;
    void fetch(`${base}/Videos/ActiveEncodings?deviceId=${encodeURIComponent(device)}&playSessionId=${encodeURIComponent(session)}`, { method: "DELETE", keepalive: true, headers }).catch(() => {});
  };
  return { manifestUrl: url.href, stop };
}

// ——— ce que les statistiques de lecture en disent ———

/** « 350 kb/s », « 4.2 Mb/s » : un palier à 350 kb/s ne s'écrit pas « 0.3 Mb/s ». */
export function formatRate(bps: number): string {
  return bps < 995_000 ? `${Math.max(1, Math.round(bps / 10_000)) * 10} kb/s` : `${(bps / 1e6).toFixed(1)} Mb/s`;
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
}

const CODECS: [RegExp, string][] = [[/^avc/, "H.264"], [/^(hvc|hev)/, "HEVC"], [/^mp4a/, "AAC"], [/^ec-3/, "E-AC-3"], [/^ac-3/, "AC-3"]];
const codecName = (codec: string) => CODECS.find(([known]) => known.test(codec))?.[1] ?? codec;

function nextLine(next: FluidLive["next"]): string | null {
  switch (next?.kind) {
    case "preparing":
      return `preparing a lighter version, ${formatRate(next.bps)}`;
    case "ready":
      return `lighter version ready, ${formatRate(next.bps)}`;
    case "coming":
      return next.bps === null ? `original file at ${clock(next.at)}` : `lighter version, ${formatRate(next.bps)}, at ${clock(next.at)}`;
    case "trying":
      return "trying the original file again";
    default:
      return null;
  }
}

/**
 * La bascule, pour le panneau « Playback Info » : ce qui est **à l'écran**, pas ce qui se charge — le raccord précède l'image de
 * plusieurs secondes. Vide tant que le fichier joue et que rien ne se prépare.
 */
export function lighterStats(live: FluidLive): [string, string][] {
  const { shown } = live;
  const next = nextLine(live.next);
  const size = shown?.width && shown.height ? ` ${shown.width}×${shown.height}` : "";
  return [
    ...(shown
      ? ([
          ["Playing", `lighter version${shown.at !== null ? ` since ${clock(shown.at)}` : ""}, ${formatRate(shown.step.targetBps)} asked for`],
          // Toujours convertie en SDR (`lightProfile`).
          ["Lighter video", `${codecName(shown.videoCodec)}${size} SDR`],
          ...(shown.audioCodec ? [["Lighter audio", codecName(shown.audioCodec)]] : []),
          ["Lighter bitrate", formatRate(shown.bps)],
        ] as [string, string][])
      : []),
    ...(live.encoding ? ([["Server encoding", "yes, for the lighter version"]] as [string, string][]) : []),
    ...(next ? ([["Next", next]] as [string, string][]) : []),
  ];
}
