// Les sous-titres ASS avec leur style, côté moteur : la place des pièces jointes relevée à l'ouverture, les polices lues
// seulement à la demande et dans leurs bornes, les blocs ASS gardés entiers à côté du texte, et leur magasin borné.
//
// Fichiers de `fixtures/ass/` : une vidéo de 2 s en 64×64, la piste `t.ass` (deux styles, un panneau positionné, un
// dessin `\p1` sans texte, un karaoké) et, selon le fichier, une piste SubRip et des pièces jointes (`fake.ttf`, octets
// quelconques déclarés `font/ttf` ; `notes.txt` ; `big.otf`, 5 000 octets déclarés `application/vnd.ms-opentype`).
//   mkvmerge.mkv : mkvmerge v.mp4 t.ass t.srt + les trois pièces jointes
//   ffmpeg.mkv   : ffmpeg -i v.mp4 -i t.ass -attach fake.ttf (mimetype=font/ttf)
//   tail.mkv     : mkvmerge v.mp4 t.ass, puis mkvpropedit --add-attachment fake.ttf
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { MemoryByteSource, type ByteSource } from "@lumen/engine/byteSource";
import { openMediaFile } from "@lumen/engine/mediaFile";
import { parseMatroska } from "@lumen/engine/matroska";
import { Remuxer, type TrackedCue } from "@lumen/engine/remuxer";
import { forEachChild, readElementAt } from "@lumen/engine/ebml";
import { readAttachedFonts, DEFAULT_FONT_LIMITS, isFontAttachment } from "@lumen/engine/attachedFonts";
import { StyledStore, parseStyledBlock } from "@lumen/engine/styledStore";
import type { StyledBlock } from "@lumen/engine/styledSubtitles";

const DIR = `${__dirname}/fixtures/ass`;
const bytes = (name: string) => new Uint8Array(readFileSync(`${DIR}/${name}`));
const EBML = { forEachChild, readElementAt };

async function opened(name: string) {
  const source = new MemoryByteSource(bytes(name));
  return { source, file: await openMediaFile(source, `test:${name}`) };
}

async function drain(name: string) {
  const { source, file } = await opened(name);
  const video = file.tracks.find((t) => t.type === "video")!;
  const remuxer = await Remuxer.open(source, file, video, null, { width: 64, height: 64 });
  const styled: StyledBlock[] = [];
  const cues: TrackedCue[] = [];
  let segments = 0;
  let withStyled = 0;
  for (let segment = await remuxer.nextSegment(); segment; segment = await remuxer.nextSegment()) {
    segments++;
    if ("styled" in segment) withStyled++;
    styled.push(...(segment.styled ?? []));
    cues.push(...segment.subtitles);
  }
  remuxer.close();
  return { file, styled, cues, segments, withStyled };
}

describe("les pièces jointes d'un Matroska", () => {
  it("leur place est relevée à l'ouverture, sans rien lire de leur contenu", async () => {
    for (const name of ["mkvmerge.mkv", "ffmpeg.mkv", "tail.mkv"]) {
      const { file } = await opened(name);
      expect(file.attachmentsAt, name).toBeGreaterThan(0);
      const element = await readElementAt(new MemoryByteSource(bytes(name)), file.attachmentsAt!);
      expect(element?.id, name).toBe(0x1941a469);
    }
    // Un fichier sans pièce jointe n'en annonce pas.
    const plain = await parseMatroska(new MemoryByteSource(segmentAfter(false)), "test:sans");
    expect(plain.attachmentsAt).toBeUndefined();
  });

  it("rangées après les images, le SeekHead en dit la place", async () => {
    const file = await parseMatroska(new MemoryByteSource(segmentAfter(true)), "test:fin");
    expect(file.attachmentsAt).toBeDefined();
    const fonts = await readAttachedFonts(new MemoryByteSource(segmentAfter(true)), file, EBML);
    expect(fonts.map((f) => [f.name, f.data.length])).toEqual([["tail.ttf", 40]]);
  });

  it("seules les polices sont rendues, dans l'ordre du fichier, octet pour octet", async () => {
    const { source, file } = await opened("mkvmerge.mkv");
    const fonts = await readAttachedFonts(source, file, EBML);
    expect(fonts.map((f) => [f.name, f.mimeType, f.data.length])).toEqual([
      ["fake.ttf", "font/ttf", 3000],
      ["big.otf", "application/vnd.ms-opentype", 5000],
    ]);
    expect(Buffer.from(fonts[0].data).equals(Buffer.from(bytes("fake.ttf")))).toBe(true);
    const viaFfmpeg = await opened("ffmpeg.mkv");
    expect((await readAttachedFonts(viaFfmpeg.source, viaFfmpeg.file, EBML)).map((f) => f.name)).toEqual(["fake.ttf"]);
  });

  it("le nombre, la taille de chacune et leur somme sont bornés avant toute lecture de contenu", async () => {
    const { file } = await opened("mkvmerge.mkv");
    const reads: [number, number][] = [];
    const counting: ByteSource = { ...new MemoryByteSource(bytes("mkvmerge.mkv")), size: bytes("mkvmerge.mkv").length, read: (offset, length) => (reads.push([offset, length]), new MemoryByteSource(bytes("mkvmerge.mkv")).read(offset, length)), close() {} };
    const names = async (limits: Partial<typeof DEFAULT_FONT_LIMITS>) => (await readAttachedFonts(counting, file, EBML, { ...DEFAULT_FONT_LIMITS, ...limits })).map((f) => f.name);
    expect(await names({ maxFontBytes: 4000 })).toEqual(["fake.ttf"]);
    expect(await names({ maxTotalBytes: 7000 })).toEqual(["fake.ttf"]);
    expect(await names({ maxFonts: 1 })).toEqual(["fake.ttf"]);
    reads.length = 0;
    expect(await names({ maxFontBytes: 100 })).toEqual([]);
    // Rien de plus long qu'un nom ou un type n'a été lu : aucune police n'est entrée dans les bornes.
    expect(Math.max(...reads.map(([, length]) => length))).toBeLessThan(1024);
  });

  it("une lecture courte saute la police, une lecture abandonnée rejette", async () => {
    const { file } = await opened("mkvmerge.mkv");
    const whole = bytes("mkvmerge.mkv");
    const short: ByteSource = { size: whole.length, read: async (offset, length) => whole.subarray(offset, Math.min(offset + length, offset + Math.max(length - 1, 64))), close() {} };
    expect(await readAttachedFonts(short, file, EBML)).toEqual([]);
    const controller = new AbortController();
    controller.abort(new Error("abandon"));
    await expect(readAttachedFonts(new MemoryByteSource(whole), file, EBML, DEFAULT_FONT_LIMITS, controller.signal)).rejects.toThrow("abandon");
  });

  it("une police se reconnaît à son type, ou à défaut à son extension", () => {
    expect(isFontAttachment("a.bin", "application/x-truetype-font")).toBe(true);
    expect(isFontAttachment("a.ttf", "application/octet-stream")).toBe(true);
    expect(isFontAttachment("A.OTF", "")).toBe(true);
    expect(isFontAttachment("cover.jpg", "image/jpeg")).toBe(false);
    expect(isFontAttachment("notes.txt", "text/plain")).toBe(false);
  });
});

describe("les blocs ASS gardés entiers", () => {
  it("chaque bloc de la piste ASS passe, champs d'origine et horloge du fichier, dessin sans texte compris", async () => {
    const { file, styled, cues } = await drain("mkvmerge.mkv");
    const ass = file.tracks.find((t) => t.codecId === "S_TEXT/ASS")!;
    const srt = file.tracks.find((t) => t.codecId === "S_TEXT/UTF8")!;
    expect(styled.every((block) => block.track === ass.number)).toBe(true);
    expect(styled.map((b) => [b.startMs, b.durationMs, b.data])).toEqual([
      [200, 1300, "0,0,Default,Ann,0,0,0,,Bonjour, {\\i1}monde{\\i0}"],
      [400, 1400, "1,1,Sign,,15,25,35,,{\\pos(320,40)}PANNEAU"],
      [400, 1400, "2,0,Sign,,0,0,0,,{\\p1}m 0 0 l 100 0 100 50 0 50{\\p0}"],
      [1000, 900, "3,0,Default,,0,0,0,,{\\k20}ka{\\k30}ra{\\k40}o{\\k50}ke"],
    ]);
    // Le texte simple, lui, ne change pas : le dessin n'y figure pas, la piste SubRip y est.
    expect(cues.filter((c) => c.track === ass.number).map((c) => c.text)).toEqual(["Bonjour, monde", "PANNEAU", "karaoke"]);
    expect(cues.filter((c) => c.track === srt.number).map((c) => c.text)).toEqual(["Bonjour"]);
  });

  it("un passage sans bloc ASS ne porte pas le champ : les fichiers sans ASS ne voient rien changer", async () => {
    const { styled, segments, withStyled } = await drain("../mp4/c-hevc-multi.mkv");
    expect(segments).toBeGreaterThan(0);
    expect([styled.length, withStyled]).toEqual([0, 0]);
  });

  it("les champs d'un bloc se lisent sans toucher aux virgules du texte", () => {
    expect(parseStyledBlock({ data: "7,2,Sign,Ann,15,25,35,fx,a, b,{\\pos(1,2)}c", startMs: 400, durationMs: null })).toEqual({
      readOrder: 7,
      layer: 2,
      style: "Sign",
      name: "Ann",
      marginL: 15,
      marginR: 25,
      marginV: 35,
      effect: "fx",
      text: "a, b,{\\pos(1,2)}c",
      startMs: 400,
      durationMs: null,
    });
    expect(parseStyledBlock({ data: "1,2,3", startMs: 0, durationMs: 1 })).toBeNull();
  });
});

describe("le magasin des blocs", () => {
  const block = (track: number, startMs: number, readOrder: number, text = "x"): StyledBlock => ({ track, startMs, durationMs: 1000, data: `${readOrder},0,Default,,0,0,0,,${text}` });

  it("une relecture redonne les mêmes blocs : gardés une fois, annoncés une fois", () => {
    const store = new StyledStore();
    const heard: number[] = [];
    store.listen(2, (blocks) => heard.push(blocks.length));
    store.add([block(2, 0, 0), block(2, 500, 1), block(3, 0, 0)], 0);
    store.add([block(2, 0, 0), block(2, 500, 1), block(2, 900, 2)], 0);
    expect(store.blocks(2).map((b) => b.startMs)).toEqual([0, 500, 900]);
    expect(store.blocks(3).length).toBe(1);
    expect(heard).toEqual([2, 1]);
  });

  it("au-delà des plafonds, il ne garde que ce qui entoure la tête de lecture", () => {
    const store = new StyledStore();
    const many = Array.from({ length: 30_000 }, (_, i) => block(2, i * 100, i));
    store.add(many, 1_500_000);
    const held = store.blocks(2);
    expect(held.length).toBeLessThanOrEqual(20_000);
    expect(held[0].startMs).toBeGreaterThanOrEqual(1_500_000 - 61_000);
    expect(held.at(-1)!.startMs).toBeLessThanOrEqual(1_500_000 + 120_000);
    // Et en caractères : quelques blocs énormes ne font pas tenir des mégaoctets.
    const heavy = new StyledStore();
    heavy.add(Array.from({ length: 300 }, (_, i) => block(2, 0, i, "y".repeat(60_000))), 0);
    expect(heavy.blocks(2).reduce((n, b) => n + b.data.length, 0)).toBeLessThanOrEqual(8 << 20);
  });
});

// --- un Matroska fait à la main : des pièces jointes rangées après la grappe, désignées par le SeekHead -------------

function segmentAfter(withAttachments: boolean): Uint8Array {
  const vint = (n: number) => (n < 127 ? Uint8Array.of(0x80 | n) : Uint8Array.of(0x40 | (n >> 8), n & 0xff));
  const id = (n: number) => {
    const out: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
    return Uint8Array.from(out);
  };
  const cat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
    return out;
  };
  const el = (n: number, payload: Uint8Array) => cat(id(n), vint(payload.length), payload);
  const u = (n: number, width = 4) => Uint8Array.from({ length: width }, (_, i) => (n >> (8 * (width - 1 - i))) & 0xff);
  const t = (s: string) => new TextEncoder().encode(s);
  const info = el(0x1549a966, el(0x2ad7b1, u(1_000_000)));
  const tracks = el(0x1654ae6b, el(0xae, cat(el(0xd7, u(1, 1)), el(0x83, u(1, 1)), el(0x86, t("V_MPEG4/ISO/AVC")), el(0xe0, cat(el(0xb0, u(64, 2)), el(0xba, u(64, 2)))))));
  const cluster = el(0x1f43b675, cat(el(0xe7, u(0)), el(0xa3, cat(Uint8Array.of(0x81, 0, 0, 0x80), new Uint8Array(16)))));
  const attachments = el(0x1941a469, el(0x61a7, cat(el(0x466e, t("tail.ttf")), el(0x4660, t("font/ttf")), el(0x465c, new Uint8Array(40).fill(7)))));
  const seekHead = (at: number) => el(0x114d9b74, el(0x4dbb, cat(el(0x53ab, id(0x1941a469)), el(0x53ac, u(at)))));
  const before = seekHead(0).length + info.length + tracks.length + cluster.length;
  const body = withAttachments ? cat(seekHead(before), info, tracks, cluster, attachments) : cat(info, tracks, cluster);
  return cat(el(0x1a45dfa3, el(0x4282, t("matroska"))), id(0x18538067), sizeOf(body.length), body);
}

/** La taille du Segment sur 8 octets (0x01 suivi de sept octets), comme les multiplexeurs l'écrivent. */
function sizeOf(n: number): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = 0x01;
  for (let i = 7, v = n; i >= 1; i--, v = Math.floor(v / 256)) out[i] = v & 0xff;
  return out;
}
