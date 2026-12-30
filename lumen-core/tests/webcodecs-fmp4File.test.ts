import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import { createSampleReader, openMediaFile, type MediaSampleReader } from "@lumen/engine/mediaFile";
import { clusterOffsetForTime, type MediaSample } from "@lumen/engine/matroska";
import { SoftwareAudioTrack } from "@lumen/engine/softwareAudio";
import { box, concat, fourcc, fullBox, i32, u16, u32, u64 } from "@lumen/engine/mp4Boxes";

const DIR = "tests/fixtures/fmp4";
const load = (name: string) => new Uint8Array(readFileSync(`${DIR}/${name}`));

function top(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: { type: string; at: number; end: number }[] = [];
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = view.getUint32(at);
    if (size < 8) throw new Error("Taille de la boîte de test invalide");
    boxes.push({ type: String.fromCharCode(...bytes.subarray(at + 4, at + 8)), at, end: at + size });
    at += size;
  }
  return boxes;
}

function reference(name: string) {
  return readFileSync(`${DIR}/${name}.packets.csv`, "utf8").trim().split("\n").map((line) => {
    const [stream, pts, , , size, pos, flags] = line.split(",");
    return { track: Number(stream) + 1, pts: Number(pts), size: Number(size), pos: Number(pos), key: flags.startsWith("K") };
  });
}

async function drain(reader: MediaSampleReader): Promise<MediaSample[]> {
  const samples: MediaSample[] = [];
  while (samples.length < 1000) {
    const sample = await reader.next();
    if (!sample) break;
    samples.push(sample);
  }
  expect(reader.exhausted).toBe(true);
  return samples;
}

describe("MP4 fragmenté lu par le lecteur de fichiers", () => {
  it.each([
    ["avc-sidx.mp4", "avc-sidx"],
    ["hevc-tfra.mov", "hevc-tfra"],
    ["avc-no-index.mp4", "avc-no-index"],
    ["avc-truncated.mp4", "avc-no-index"],
  ])("%s rend les paquets complets de ffprobe, octet par octet", async (name, ref) => {
    const bytes = load(name);
    const source = new MemoryByteSource(bytes);
    const file = await openMediaFile(source);
    expect(file.tracks.map((track) => track.codecId)).toEqual([
      name.endsWith(".mov") ? "V_MPEGH/ISO/HEVC" : "V_MPEG4/ISO/AVC", "A_AAC", "A_AC3",
    ]);
    const samples = await drain(createSampleReader(source, file, file.firstClusterOffset!));
    const packets = reference(ref).filter((packet) => packet.pos + packet.size <= bytes.length);
    for (const [track, scale] of [[1, 12288], [2, 48000], [3, 48000]]) {
      const expected = packets.filter((packet) => packet.track === track);
      const actual = samples.filter((sample) => sample.trackNumber === track);
      expect(actual).toHaveLength(expected.length);
      expected.forEach((packet, i) => {
        expect(actual[i].data).toEqual(bytes.subarray(packet.pos, packet.pos + packet.size));
        expect(Math.abs(actual[i].timestampUs - packet.pts * 1e6 / scale)).toBeLessThanOrEqual(1);
        expect(actual[i].isKey).toBe(packet.key);
      });
    }
  });

  it.each(["avc-sidx.mp4", "hevc-tfra.mov"])("%s donne une durée et permet deux reprises sans lire depuis le début", async (name) => {
    const source = new MemoryByteSource(load(name));
    const file = await openMediaFile(source);
    expect(file.durationSeconds).toBeGreaterThanOrEqual(6);
    expect(file.durationSeconds).toBeLessThan(6.1);
    expect(file.cues.length).toBeGreaterThanOrEqual(6);
    const initial = file.firstClusterOffset!;
    const reader = createSampleReader(source, file, initial);
    for (const second of [2.4, 4.6]) {
      const offset = clusterOffsetForTime(file, second * 1e6, 1)!;
      expect(offset).toBeGreaterThan(initial);
      reader.seekTo(offset);
      const samples = await drain(reader);
      for (const track of [1, 2, 3]) {
        const first = samples.find((sample) => sample.trackNumber === track);
        expect(first?.timestampUs).toBeGreaterThan(0);
        expect(first?.timestampUs).toBeLessThan(second * 1e6);
      }
      expect(samples.find((sample) => sample.trackNumber === 1)?.isKey).toBe(true);
    }
  });

  it("décode la piste AC-3 d'un moof séparé après un saut avec le décodeur partagé", async () => {
    const source = new MemoryByteSource(load("hevc-tfra.mov"));
    const file = await openMediaFile(source);
    const audio = await SoftwareAudioTrack.open(source, 3, "A_AC3", file);
    const decoded = audio.samples(4.2);
    try {
      expect(audio.format).toEqual({ sampleRate: 48000, numberOfChannels: 1 });
      const block = (await decoded.next()).value!;
      expect(block.timestampSeconds).toBeGreaterThan(4.16);
      expect(block.timestampSeconds).toBeLessThan(4.24);
      expect(Math.max(...block.planes[0].map(Math.abs))).toBeGreaterThan(0.05);
    } finally {
      await decoded.return(undefined);
      audio.close();
    }
  });

  it("borne le parcours sans index, sans demander les mdat pour l'ouverture", async () => {
    const bytes = load("avc-no-index.mp4");
    const underlying = new MemoryByteSource(bytes);
    const reads: [number, number][] = [];
    const source = {
      size: bytes.length,
      read: (at: number, length: number) => {
        reads.push([at, length]);
        return underlying.read(at, length);
      },
      close: () => {},
    };
    const file = await openMediaFile(source);
    expect(file.cues).toEqual([]);
    expect(file.durationSeconds).toBeNull();
    expect(reads.length).toBeLessThanOrEqual(18);
    expect(reads.reduce((sum, [, count]) => sum + count, 0)).toBeLessThan(bytes.length / 2);
    const first = await createSampleReader(source, file, file.firstClusterOffset!).next();
    expect(first?.data.length).toBeGreaterThan(0);
  });

  it("suit un sidx hiérarchique, puis la chaîne d'un second sidx après les médias", async () => {
    const media = load("avc-sidx.mp4");
    const topLevel = top(media);
    const first = topLevel.find((b) => b.type === "moof")!.at;
    const second = topLevel.filter((b) => b.type === "moof")[3].at;
    const before = media.subarray(0, topLevel.find((b) => b.type === "sidx")!.at);
    const firstPart = media.subarray(first, second);
    const secondPart = media.subarray(second);
    const sidx = (start: number, length: number, time: number, branch = false) => fullBox(
      "sidx", 0, 0, u32(1), u32(1000), u32(start), u32(0), u16(0), u16(1),
      u32(length + (branch ? 0x80000000 : 0)), u32(time), u32(0x90000000),
    );
    const child = sidx(0, firstPart.length, 3000);
    const root = sidx(0, child.length + firstPart.length, 3000, true);
    const suffix = sidx(3000, secondPart.length, 3000);
    const source = new MemoryByteSource(concat(before, root, child, firstPart, suffix, secondPart));
    const file = await openMediaFile(source);
    const offset = clusterOffsetForTime(file, 3_900_000, 1)!;
    expect(offset).toBe(before.length + root.length + child.length + firstPart.length + suffix.length);
    const firstVideo = (await drain(createSampleReader(source, file, offset))).find((sample) => sample.trackNumber === 1);
    expect(firstVideo?.timestampUs).toBe(3_000_000);
    expect(firstVideo?.isKey).toBe(true);
  });
});

const syntheticInit = new Uint8Array(readFileSync("tests/fixtures/mp4/d-fragmented.mp4"));
const init = syntheticInit.subarray(0, top(syntheticInit).find((b) => b.type === "moof")!.at);

describe("champs fMP4 et refus nommés", () => {
  it("enchaîne deux trun, un décalage d'adresse négatif et une composition signée", async () => {
    const media = box("mdat", Uint8Array.of(11, 12, 21, 22, 31, 32));
    const prefix = concat(init, box("styp"), box("emsg"));
    const moofStart = prefix.length + media.length;
    const fragment = box("moof", box("traf",
      fullBox("tfhd", 0, 0x3b, u32(1), u64(moofStart), u32(1), u32(1024), u32(2), u32(0x01010000)),
      fullBox("tfdt", 0, 0, u32(2048)),
      fullBox("trun", 1, 0x805, u32(2), i32(-6), u32(0x02000000), i32(-1024), i32(0)),
      fullBox("trun", 0, 0, u32(1)),
      fullBox("sgpd", 1, 0, fourcc("rap "), u32(1), u32(1), Uint8Array.of(0x80)),
      fullBox("sbgp", 0, 0, fourcc("rap "), u32(2), u32(2), u32(0), u32(1), u32(0x10001)),
    ));
    const source = new MemoryByteSource(concat(prefix, media, fragment));
    const file = await openMediaFile(source);
    const samples = await drain(createSampleReader(source, file, file.firstClusterOffset!));
    expect(samples.map((sample) => [sample.timestampUs, sample.isKey, [...sample.data]])).toEqual([
      [83333, true, [11, 12]], [250000, false, [21, 22]], [333333, true, [31, 32]],
    ]);
  });

  it("reprend au second moof sans tfdt en gardant l'horloge trouvée au parcours initial", async () => {
    const make = (first: boolean) => {
      const moof = (offset: number) => box("moof", box("traf",
        fullBox("tfhd", 0, 0x020038, u32(1), u32(1024), u32(1), u32(0x02000000)),
        ...(first ? [fullBox("tfdt", 1, 0, u64(2 ** 32))] : []),
        fullBox("trun", 0, 1, u32(1), i32(offset)),
      ));
      return concat(moof(moof(0).length + 8), box("mdat", Uint8Array.of(first ? 1 : 2)));
    };
    const source = new MemoryByteSource(concat(init, make(true), make(false)));
    const file = await openMediaFile(source);
    expect(file.cues).toHaveLength(2);
    const second = file.cues[1];
    expect(second.timeUs).toBe(Math.round((2 ** 32 + 1024) * 1e6 / 12288));
    const reader = createSampleReader(source, file, second.clusterOffset);
    expect((await reader.next())?.data).toEqual(Uint8Array.of(2));
    expect(await reader.next()).toBeNull();
  });

  it("refuse un nombre d'échantillons démesuré même sans champs par échantillon", async () => {
    const forged = (count: number) => concat(init, box("moof", box("traf", fullBox("tfhd", 0, 0, u32(1)), fullBox("trun", 0, 0, u32(count)))));
    await expect(openMediaFile(new MemoryByteSource(forged(0xffffffff)))).rejects.toThrow(/1000000 échantillons/);
    // Sous cette borne, des échantillons de zéro octet que rien ne prouve : pas un million d'objets non plus.
    await expect(openMediaFile(new MemoryByteSource(forged(900_000)))).rejects.toThrow(/100000 échantillons à garder/);
  });

  it("refuse un fichier qui ne contient encore aucun fragment", async () => {
    await expect(openMediaFile(new MemoryByteSource(init))).rejects.toThrow(/aucun fragment lisible/);
  });

  it("nomme le chiffrement, sur un vrai fichier CENC comme sur une entrée renommée", async () => {
    await expect(openMediaFile(new MemoryByteSource(load("encrypted.mp4")))).rejects.toThrow("MP4 chiffré (encv)");
    const bytes = load("avc-sidx.mp4");
    bytes.set(fourcc("enca"), find(bytes, "mp4a"));
    await expect(openMediaFile(new MemoryByteSource(bytes))).rejects.toThrow("MP4 chiffré (enca)");
  });

  it("lit un fichier déchiffré qui a gardé son pssh", async () => {
    const source = new MemoryByteSource(concat(init, box("pssh", new Uint8Array(24)), syntheticInit.subarray(init.length)));
    // Le fragment adresse ses données depuis lui-même ou depuis le début : on ne vérifie que l'ouverture.
    expect((await openMediaFile(source)).tracks[0].codecId).toBe("V_MPEG4/ISO/AVC");
  });
});

/** L'adresse d'un nom de boîte, cherché dans les octets. */
function find(bytes: Uint8Array, type: string, from = 0): number {
  const at = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(type, from, "latin1");
  if (at < 0) throw new Error(`${type} absent`);
  return at;
}

const VIDEO = 1;
const pictures = (samples: MediaSample[]) => samples.filter((sample) => sample.trackNumber === VIDEO);
async function readAll(bytes: Uint8Array) {
  const source = new MemoryByteSource(bytes);
  const file = await openMediaFile(source);
  return { source, file, samples: await drain(createSampleReader(source, file, file.firstClusterOffset!)) };
}

describe("un index est une aide, pas le fichier", () => {
  /** Déplace d'un octet chaque adresse de la table des images : ce que laisse un fichier réécrit sans refaire son index. */
  const shiftedTfra = () => {
    const bytes = load("hevc-tfra.mov");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tfra = find(bytes, "tfra") + 4;
    const count = view.getUint32(tfra + 12);
    for (let i = 0; i < count; i++) {
      const at = tfra + 16 + i * 19 + 8;
      view.setUint32(at + 4, view.getUint32(at + 4) + 1);
    }
    return bytes;
  };

  it("un mfra qui désigne autre chose que des fragments est laissé, et le film se lit", async () => {
    const { file, samples } = await readAll(shiftedTfra());
    expect(file.cues).toEqual([]);
    expect(pictures(samples)).toHaveLength(72);
  });

  it("un mfra dont les instants sont faux est laissé", async () => {
    const bytes = load("hevc-tfra.mov");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tfra = find(bytes, "tfra") + 4;
    const count = view.getUint32(tfra + 12);
    view.setUint32(tfra + 16 + (count - 1) * 19 + 4, 90 * 12288);
    const { file, samples } = await readAll(bytes);
    expect(file.cues).toEqual([]);
    expect(pictures(samples)).toHaveLength(72);
  });

  it("un sidx abîmé est laissé, et le film se lit", async () => {
    const bytes = load("avc-sidx.mp4");
    // Échelle nulle.
    bytes.fill(0, find(bytes, "sidx") + 12, find(bytes, "sidx") + 16);
    const { file, samples } = await readAll(bytes);
    expect(file.cues).toEqual([]);
    expect(pictures(samples)).toHaveLength(72);
  });

  it("un sidx qui ne dit rien de ses points d'accès sert quand même", async () => {
    const bytes = load("avc-sidx.mp4");
    const sidx = find(bytes, "sidx");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const table = sidx + 4 + 4 + 8 + (bytes[sidx + 4] === 1 ? 16 : 8) + 4;
    const count = view.getUint16(table - 2);
    for (let i = 0; i < count; i++) view.setUint32(table + i * 12 + 8, 0);
    expect((await readAll(bytes)).file.cues.length).toBeGreaterThanOrEqual(6);
  });

  it("un fichier coupé garde les sauts que son sidx permet encore", async () => {
    const whole = load("avc-sidx.mp4");
    const { file } = await readAll(whole.subarray(0, Math.floor(whole.length * 0.7)));
    expect(file.cues.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...file.cues.map((cue) => cue.clusterOffset))).toBeLessThan(whole.length * 0.7);
  });

  it("aligne un sidx qui part de zéro sur une image qui commence à cent secondes", async () => {
    const { file, source, samples } = await readAll(load("late-start.mp4"));
    expect(pictures(samples)[0].timestampUs).toBe(100_000_000);
    expect(file.cues.map((cue) => cue.timeUs / 1e6)).toEqual([100, 101, 102, 103]);
    const reader = createSampleReader(source, file, clusterOffsetForTime(file, 102.5e6, VIDEO)!);
    expect(pictures(await drain(reader))[0].timestampUs).toBe(102_000_000);
  });

  it("remonte à l'image clé quand le mfra désigne un fragment qui n'en a pas", async () => {
    const { file, source } = await readAll(load("short-fragments.mp4"));
    const reader = createSampleReader(source, file, file.firstClusterOffset!);
    // Une image clé toutes les deux secondes, un fragment toutes les 0,4 s : 3,5 s se lit depuis 2 s.
    const asked = clusterOffsetForTime(file, 3_500_000, VIDEO)!;
    const between = file.cues.filter((cue) => cue.timeUs > 2_100_000 && cue.timeUs < 3_500_000);
    expect(between.length).toBeGreaterThan(0);
    reader.seekTo(asked);
    const read = pictures(await drain(reader));
    // Le fragment qui la porte peut commencer par la fin du groupe d'avant, que le remultiplexeur écarte.
    expect(read.find((sample) => sample.isKey)?.timestampUs).toBe(2_000_000);
    expect(read[0].timestampUs).toBeGreaterThan(1_500_000);
  });

  it("n'offre pas de saut quand les fragments ne disent pas leur instant", async () => {
    const bytes = load("hevc-tfra.mov");
    for (let at = bytes.indexOf(0x74); at >= 0;) {
      let next: number;
      try { next = find(bytes, "tfdt", at); } catch { break; }
      bytes.set(fourcc("free"), next);
      at = next + 4;
    }
    const { file, samples } = await readAll(bytes);
    expect(file.cues).toEqual([]);
    expect(pictures(samples)).toHaveLength(72);
    expect(pictures(samples).at(-1)!.timestampUs).toBeGreaterThan(5_800_000);
  });
});

describe("formes de fichiers rencontrées", () => {
  it("réunit le PCM par blocs, sans en perdre un octet", async () => {
    const { file, samples } = await readAll(load("pcm.mov"));
    expect(file.tracks[1].codecId).toBe("A_PCM/INT/LIT");
    const blocks = samples.filter((sample) => sample.trackNumber === 2);
    // Quatre secondes à 8 kHz, 16 bits mono : 64 000 octets, en blocs d'un dixième de seconde au plus.
    expect(blocks.reduce((sum, block) => sum + block.data.length, 0)).toBe(64_000);
    expect(blocks.length).toBeLessThan(60);
    const bytes = load("pcm.mov");
    const expected = reference("pcm").filter((packet) => packet.track === 2);
    expect(Buffer.concat(blocks.map((block) => block.data))).toEqual(Buffer.concat(expected.map(({ pos, size }) => bytes.subarray(pos, pos + size))));
    blocks.reduce((end, block) => (expect(Math.abs(block.timestampUs - end)).toBeLessThanOrEqual(1), block.timestampUs + block.durationUs!), 0);
  });

  it("réunit une trame PCM par échantillon, la forme de la norme, en onze blocs par seconde au plus", async () => {
    const whole = load("pcm.mov");
    const head = whole.subarray(0, top(whole).find((b) => b.type === "moof")!.at);
    const data = Uint8Array.from({ length: 16_000 }, (_, i) => i % 251);
    const moof = (offset: number) => box("moof", box("traf",
      fullBox("tfhd", 0, 0x020038, u32(2), u32(1), u32(2), u32(0x02000000)), fullBox("tfdt", 0, 0, u32(0)), fullBox("trun", 0, 1, u32(8000), i32(offset))));
    const { samples } = await readAll(concat(head, moof(moof(0).length + 8), box("mdat", data)));
    expect(samples.length).toBeLessThanOrEqual(11);
    expect(Buffer.concat(samples.map((sample) => sample.data))).toEqual(Buffer.from(data));
    expect(samples[1].timestampUs).toBe(samples[0].durationUs);
  });

  it("ne prend pas la durée du seul moov pour celle du film", async () => {
    const { file, samples } = await readAll(load("prefix-no-index.mp4"));
    // Le moov décrit la première demi-seconde, et `mvhd` ne compte qu'elle.
    expect(file.durationSeconds).toBeNull();
    expect(Math.max(...pictures(samples).map((sample) => sample.timestampUs))).toBeGreaterThan(3_900_000);
    const expected = reference("prefix-no-index");
    for (const track of [1, 2]) {
      expect(samples.filter((sample) => sample.trackNumber === track).map((sample) => sample.data.length))
        .toEqual(expected.filter((packet) => packet.track === track).map((packet) => packet.size));
    }
  });

  it("garde image et son ensemble quand chaque piste a son moof, même à sept pistes", async () => {
    const { samples } = await readAll(load("many-tracks.mp4"));
    const reached = new Map<number, number>();
    let lead = 0;
    for (const sample of samples) {
      reached.set(sample.trackNumber, sample.timestampUs);
      if (reached.size === 7) lead = Math.max(lead, Math.max(...reached.values()) - Math.min(...reached.values()));
      // Aucune piste n'attend que la première seconde d'image soit passée.
      else expect(sample.timestampUs).toBeLessThan(500_000);
    }
    expect(reached.size).toBe(7);
    expect(lead).toBeLessThan(500_000);
  });

  it("passe un fragment d'une piste que la description ne nomme pas, en gardant l'adresse des suivants", async () => {
    // Sans base ni `default-base-is-moof`, les données d'un traf suivent celles du précédent.
    const traf = (id: number, size: number, ...run: Uint8Array[]) => box("traf",
      fullBox("tfhd", 0, 0x38, u32(id), u32(1024), u32(size), u32(0x02000000)), fullBox("tfdt", 0, 0, u32(0)), ...run);
    const moof = (first: number) => box("moof", traf(99, 3, fullBox("trun", 0, 1, u32(1), i32(first))), traf(1, 2, fullBox("trun", 0, 0, u32(1))));
    const fragment = concat(moof(moof(0).length + 8), box("mdat", Uint8Array.of(9, 9, 9, 5, 6)));
    const { samples } = await readAll(concat(init, fragment));
    expect(samples.map((sample) => [...sample.data])).toEqual([[5, 6]]);
  });

  it("lit une composition négative écrite en version 0", async () => {
    const moof = (offset: number) => box("moof", box("traf",
      fullBox("tfhd", 0, 0x020038, u32(1), u32(1024), u32(1), u32(0x02000000)), fullBox("tfdt", 0, 0, u32(12288)),
      fullBox("trun", 0, 0x801, u32(1), i32(offset), i32(-1024))));
    const { samples } = await readAll(concat(init, moof(moof(0).length + 8), box("mdat", Uint8Array.of(1))));
    expect(samples[0].timestampUs).toBe(Math.round((11264 - 0) * 1e6 / 12288));
  });

  it("lit par ses tables un MP4 qui annonce des fragments et n'en a aucun", async () => {
    const plain = new Uint8Array(readFileSync("tests/fixtures/mp4/b-moov-end.mp4"));
    const moov = top(plain).find((b) => b.type === "moov")!;
    const announced = concat(plain.subarray(0, moov.at), box("moov", plain.subarray(moov.at + 8, moov.end), box("mvex")), plain.subarray(moov.end));
    const [a, b] = [await readAll(plain), await readAll(announced)];
    expect(b.samples).toEqual(a.samples);
    expect(b.samples.length).toBeGreaterThan(10);
  });

  it("relit un fichier qui s'est allongé, et garde l'en-tête d'un fichier inchangé", async () => {
    const whole = load("avc-no-index.mp4");
    const cut = new MemoryByteSource(whole.subarray(0, Math.floor(whole.length / 2)));
    const first = await openMediaFile(cut, "grandit");
    expect(await openMediaFile(cut, "grandit")).toBe(first);
    const grown = await openMediaFile(new MemoryByteSource(whole), "grandit");
    expect(grown.segmentEnd).toBe(whole.length);
  });
});

describe("ce que la lecture demande au serveur", () => {
  /** Une source qui tient ses morceaux comme `HttpByteSource` : ce qui est en main ne se redemande pas. */
  function counted(bytes: Uint8Array, inHand: boolean) {
    const memory = new MemoryByteSource(bytes);
    const exact: [number, number][] = [];
    return {
      exact,
      size: bytes.length,
      read: (at: number, length: number) => memory.read(at, length),
      inHand: () => inHand,
      readExactly: (at: number, end: number) => (exact.push([at, end]), memory.read(at, end - at + 1)),
      close: () => {},
    };
  }

  it("aucune requête à part pour des en-têtes déjà en mémoire", async () => {
    const source = counted(load("avc-no-index.mp4"), true);
    const file = await openMediaFile(source);
    await drain(createSampleReader(source, file, file.firstClusterOffset!));
    expect(source.exact).toEqual([]);
  });

  it("s'arrête à quatre maillons d'une chaîne de sidx, sans index", async () => {
    const media = load("avc-no-index.mp4");
    const moofs = top(media).filter((b) => b.type === "moof");
    const end = top(media).at(-1)!.end;
    // Un sidx devant chaque fragment, espacés de plus d'une fenêtre : autant de requêtes que de maillons.
    const parts = moofs.map((moof, i) => {
      const part = concat(box("free", new Uint8Array(5000)), media.subarray(moof.at, moofs[i + 1]?.at ?? end));
      return concat(fullBox("sidx", 0, 0, u32(1), u32(1000), u32(i * 1000), u32(0), u16(0), u16(1), u32(part.length), u32(1000), u32(0x90000000)), part);
    });
    const source = counted(concat(media.subarray(0, moofs[0].at), ...parts, ...parts), false);
    const file = await openMediaFile(source);
    expect(file.cues).toEqual([]);
    expect(source.exact.length).toBeLessThan(24);
  });
});
