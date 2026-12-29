import { describe, expect, it, vi } from "vitest";
import type { ByteSource } from "@lumen/engine/byteSource";
import type { MatroskaTrack } from "@lumen/engine/matroska";

const parsed: { file: unknown } = { file: null };
vi.mock("@lumen/engine/matroska", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lumen/engine/matroska")>()),
  parseMatroska: async () => parsed.file,
}));
const queued: { trackNumber: number; timestampUs: number; data: Uint8Array }[] = [];
let failure: Error | null = null;
vi.mock("@lumen/engine/sampleReader", () => ({
  SampleReader: class {
    async next() {
      if (failure) throw failure;
      return queued.shift() ?? null;
    }
  },
}));

import { NetworkUnavailable } from "@lumen/engine/byteSource";
import { isRandomAccessPoint } from "@lumen/engine/codecConfig";
import { openMediaFile } from "@lumen/engine/mediaFile";
import { videoSampleEntry } from "@lumen/engine/mp4SampleEntries";
import { plannedMimeTypes } from "@lumen/engine/remuxer";
import { isVp9Record, parseVp9KeyFrame, vp9CodecString, vp9Level, vp9Record } from "@lumen/engine/vp9Config";

const hex = (text: string) => new Uint8Array(text.match(/../g)!.map((pair) => parseInt(pair, 16)));
// Le début des premières images clés de deux fichiers encodés par libvpx, 1280 × 546, 24 i/s.
const KEY_8 = hex("82498342404ff022160838241c185c1803746fe9fbc0f89f");
const KEY_10 = hex("924983425027f8110b051c120e0c340c01a06fe7fbd47c2f");
const HDR = { primaries: 9, transferCharacteristics: 16, matrixCoefficients: 9, range: 1 };

function vp9Track(extra: Partial<MatroskaTrack> = {}): MatroskaTrack {
  return {
    number: 1, type: "video", codecId: "V_VP9", codecPrivate: null, language: null, name: null, isDefault: true, isForced: false,
    isHearingImpaired: false, isEnabled: true, defaultDurationNs: 41_666_667, video: { width: 1280, height: 546 }, ...extra,
  };
}
const SOURCE = { size: 1000, read: async (_: number, n: number) => new Uint8Array(n).fill(0x1a), close: () => {} } as unknown as ByteSource;
async function open(track: MatroskaTrack, samples: { timestampUs: number; data: Uint8Array }[]) {
  queued.splice(0, queued.length, ...samples.map((s) => ({ trackNumber: 1, ...s })));
  parsed.file = { tracks: [track], cues: [], segmentDataStart: 0, segmentEnd: 1000, firstClusterOffset: 0 };
  await openMediaFile(SOURCE);
  return plannedMimeTypes(track, null).video;
}

describe("VP9 : la description lue dans la première image clé", () => {
  it("lit le profil, la profondeur, la matrice et la taille", () => {
    expect(parseVp9KeyFrame(KEY_8)).toEqual({ profile: 0, bitDepth: 8, chroma: 1, matrix: 1, fullRange: false, width: 1280, height: 546 });
    expect(parseVp9KeyFrame(KEY_10)).toEqual({ profile: 2, bitDepth: 10, chroma: 1, matrix: 9, fullRange: false, width: 1280, height: 546 });
    expect(parseVp9KeyFrame(KEY_8.subarray(0, 6))).toBeNull();
    expect(parseVp9KeyFrame(hex("8600408092000000000000"))).toBeNull();
  });

  it("calcule le niveau d'après la taille et la cadence", () => {
    expect(vp9Level(1280, 546, 24)).toBe(31);
    expect(vp9Level(1920, 1080, 24)).toBe(40);
    expect(vp9Level(1920, 1080, 60)).toBe(41);
    expect(vp9Level(3840, 2160, 60)).toBe(51);
    expect(vp9Level(65536, 65536, 60)).toBeNull();
  });

  it("nomme un film ordinaire en court, un HDR en entier", async () => {
    expect(await open(vp9Track(), [{ timestampUs: 0, data: KEY_8 }])).toBe('video/mp4; codecs="vp09.00.31.08"');
    const hdr = vp9Track({ video: { width: 1280, height: 546, colour: HDR } });
    expect(await open(hdr, [{ timestampUs: 0, data: KEY_10 }])).toBe('video/mp4; codecs="vp09.02.31.10.01.09.16.09.00"');
  });

  it("mesure la cadence quand le conteneur ne la dit pas", async () => {
    const samples = Array.from({ length: 20 }, (_, i) => ({ timestampUs: i * 10_000, data: KEY_8 }));
    expect(await open(vp9Track({ defaultDurationNs: null }), samples)).toBe('video/mp4; codecs="vp09.00.40.08"');
  });

  it("garde le niveau que dit le CodecPrivate d'un Matroska", async () => {
    const track = vp9Track({ codecPrivate: new Uint8Array([1, 1, 0, 2, 1, 41, 3, 1, 8, 4, 1, 1]) });
    expect(await open(track, [{ timestampUs: 0, data: KEY_8 }])).toBe('video/mp4; codecs="vp09.00.41.08"');
  });

  it("refuse par le même nom une piste sans image clé lisible, et laisse remonter une coupure", async () => {
    expect(await open(vp9Track(), [{ timestampUs: 0, data: new Uint8Array(30) }])).toBeNull();
    failure = new NetworkUnavailable("coupure");
    await expect(open(vp9Track(), [])).rejects.toBe(failure);
    failure = null;
  });

  it("écrit dans l'entrée vp09 le vpcC dont vient la chaîne", () => {
    const record = vp9Record(parseVp9KeyFrame(KEY_10)!, 24, HDR, null)!;
    expect([...record]).toEqual([1, 0, 0, 0, 2, 31, 0xa2, 9, 16, 9, 0, 0]);
    const entry = String.fromCharCode(...videoSampleEntry("V_VP9", record, 1280, 546));
    expect(entry.slice(4, 8)).toBe("vp09");
    expect(entry).toContain("vpcC" + String.fromCharCode(...record));
    // Un niveau « inconnu » n'est pas une description.
    expect(isVp9Record(record.map((b, i) => (i === 5 ? 0 : b)))).toBe(false);
    expect(vp9CodecString(new Uint8Array(4))).toBeNull();
  });

  it("n'ouvre un saut que sur une vraie image clé", () => {
    expect(isRandomAccessPoint(KEY_8, "V_VP9", 4)).toBe(true);
    expect(isRandomAccessPoint(new Uint8Array([0x86, 0, 0]), "V_VP9", 4)).toBe(false); // prédite
    expect(isRandomAccessPoint(new Uint8Array([0x88]), "V_VP9", 4)).toBe(false); // image déjà montrée
  });
});
