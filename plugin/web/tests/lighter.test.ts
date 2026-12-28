// La version allégée demandée au serveur Jellyfin.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SoundTooHeavy, formatRate, lightAddress, lightProfile, lighterStats, negotiateLight, type LightAsk } from "../src/lighter";

const ask: LightAsk = {
  server: "https://exemple.test/jf/",
  token: "jeton",
  userId: "u",
  itemId: "film",
  mediaSourceId: "source",
  audioIndex: 2,
  streams: [{ Type: "Audio", Index: 1, BitRate: 128_000 }, { Type: "Audio", Index: 2, BitRate: 640_000 }],
  targetBps: 3_000_000,
  maxWidth: 1280,
  audioBps: null,
  atSeconds: 84.5,
  sound: { codec: "eac3", copied: true },
  soundFixed: false,
};
const URL_JF = "/videos/film/master.m3u8?DeviceId=app&PlaySessionId=s1&ApiKey=jeton&VideoBitrate=2552000&AudioBitrate=448000";

afterEach(() => vi.unstubAllGlobals());

describe("le profil", () => {
  it("ne laisse rien lire directement, et garde le codec du son qui joue", () => {
    const profile = lightProfile(ask);
    expect(profile.DirectPlayProfiles).toEqual([]);
    expect(profile.TranscodingProfiles[0]).toMatchObject({ VideoCodec: "h264", AudioCodec: "eac3", MaxAudioChannels: "8", Protocol: "hls", Container: "mp4" });
    expect(lightProfile({ ...ask, sound: { codec: "aac", copied: false } }).TranscodingProfiles[0]).toMatchObject({ AudioCodec: "aac", MaxAudioChannels: "6" });
  });
  it("aux petits débits : de l'AAC stéréo, quel que soit le son qui joue", () => {
    const low = lightProfile({ ...ask, targetBps: 600_000, maxWidth: 640, audioBps: 96_000 });
    expect(low.TranscodingProfiles[0]).toMatchObject({ AudioCodec: "aac", MaxAudioChannels: "2" });
    expect(low.CodecProfiles[1]).toMatchObject({ Type: "VideoAudio", Codec: "aac" });
    expect(lightProfile(ask).CodecProfiles).toHaveLength(1);
  });
});

it("l'adresse ne porte plus le jeton", () => {
  expect(lightAddress(ask.server, URL_JF).href).not.toMatch(/api_?key|jeton/i);
  // Ce que `PlaylistMiddleware` attend pour compresser la liste.
  expect(lightAddress(ask.server, URL_JF).searchParams.has("LumenLighter")).toBe(true);
});

describe("la demande", () => {
  const answer = (body: unknown, status = 200) => vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));

  it("part de la position, sur la piste qui joue, le jeton en en-tête ; l'arrêt ne vise que cette séance", async () => {
    const fetched = answer({ PlaySessionId: "s1", MediaSources: [{ TranscodingUrl: URL_JF }] });
    vi.stubGlobal("fetch", fetched);
    const { manifestUrl, stop } = await negotiateLight(ask, new AbortController().signal);
    expect(manifestUrl.startsWith("https://exemple.test/jf/videos/film/master.m3u8?")).toBe(true);
    const [address, init] = fetched.mock.calls[0];
    expect(address).toBe("https://exemple.test/jf/Items/film/PlaybackInfo?userId=u");
    expect((init!.headers as Record<string, string>).Authorization).toBe('MediaBrowser Token="jeton"');
    expect(JSON.parse(init!.body as string)).toMatchObject({ StartTimeTicks: 845_000_000, AudioStreamIndex: 2, EnableDirectPlay: false, MaxStreamingBitrate: 3_000_000 });
    stop();
    const [stopped, how] = fetched.mock.calls[1];
    expect(stopped).toBe("https://exemple.test/jf/Videos/ActiveEncodings?deviceId=app&playSessionId=s1");
    expect(how!.method).toBe("DELETE");
  });

  it("lève quand le compte n'a pas droit au transcodage, ou que le serveur refuse", async () => {
    vi.stubGlobal("fetch", answer({ MediaSources: [{}] }));
    await expect(negotiateLight(ask, new AbortController().signal)).rejects.toThrow(/no lighter version/);
    vi.stubGlobal("fetch", answer({}, 403));
    await expect(negotiateLight(ask, new AbortController().signal)).rejects.toThrow(/403/);
  });

  const asked = async (video: number, audio: number, more: Partial<LightAsk>) => {
    vi.stubGlobal("fetch", answer({ MediaSources: [{ TranscodingUrl: `/videos/film/master.m3u8?VideoBitrate=${video}&AudioBitrate=${audio}` }] }));
    const { searchParams } = new URL((await negotiateLight({ ...ask, ...more }, new AbortController().signal)).manifestUrl);
    return ["VideoBitrate", "AudioBitrate", "AllowAudioStreamCopy"].map((name) => searchParams.get(name));
  };

  it("laisse passer un son copié plus lourd que le plafond du serveur, l'image rend la différence", async () => {
    expect(await asked(2_552_000, 448_000, {})).toEqual(["2328000", "672000", null]);
    // La piste du serveur, quand aucune n'est nommée : la première.
    expect(await asked(2_552_000, 64_000, { audioIndex: null })).toEqual(["2481600", "134400", null]);
  });

  it("sauf s'il ne laissait rien à l'image — et là où aucun autre codec ne passe, c'est un refus nommé", async () => {
    const heavy = { targetBps: 1_000_000 };
    expect(await asked(552_000, 448_000, heavy)).toEqual(["552000", "448000", null]);
    await expect(asked(552_000, 448_000, { ...heavy, soundFixed: true })).rejects.toBeInstanceOf(SoundTooHeavy);
    // Redemandée en AAC, la même version est accordée.
    expect(await asked(552_000, 448_000, { ...heavy, soundFixed: true, sound: { codec: "aac", copied: false } })).toEqual(["552000", "448000", null]);
    // L'AC-3 ré-encodé reste de l'AC-3.
    expect(await asked(552_000, 448_000, { ...heavy, soundFixed: true, sound: { codec: "ac3", copied: true } })).toEqual(["552000", "448000", null]);
  });

  it("sous 1,5 Mb/s, le son est réduit, sa copie interdite, et l'image prend la différence", async () => {
    expect(await asked(616_000, 384_000, { targetBps: 1_000_000, audioBps: 128_000 })).toEqual(["872000", "128000", "false"]);
    expect(await asked(222_000, 128_000, { targetBps: 350_000, audioBps: 64_000 })).toEqual(["286000", "64000", "false"]);
  });
});

describe("les statistiques de lecture", () => {
  const quiet = { shown: null, loading: null, next: null, encoding: false };
  const shown = { step: { targetBps: 350_000, tier: 4 }, at: 3725, videoCodec: "avc1.42c01e", audioCodec: "mp4a.40.2", width: 426, height: 178, bps: 372_000 };

  it("rien tant que le fichier joue ; ce qui se prépare se dit sans prétendre être à l'écran", () => {
    expect(lighterStats(quiet)).toEqual([]);
    expect(lighterStats({ ...quiet, encoding: true, next: { kind: "coming", bps: 1_500_000, at: 65 } })).toEqual([
      ["Server encoding", "yes, for the lighter version"],
      ["Next", "lighter version, 1.5 Mb/s, at 1:05"],
    ]);
  });

  it("la version à l'écran : depuis quand, sa taille, son débit réel", () => {
    expect(lighterStats({ ...quiet, shown, encoding: true, next: { kind: "trying" } })).toEqual([
      ["Playing", "lighter version since 1:02:05, 350 kb/s asked for"],
      ["Lighter video", "H.264 426×178 SDR"],
      ["Lighter audio", "AAC"],
      ["Lighter bitrate", "370 kb/s"],
      ["Server encoding", "yes, for the lighter version"],
      ["Next", "trying the original file again"],
    ]);
  });

  it("un débit sous 1 Mb/s s'écrit en kb/s", () => {
    expect([350_000, 994_000, 1_000_000].map(formatRate)).toEqual(["350 kb/s", "990 kb/s", "1.0 Mb/s"]);
  });
});
