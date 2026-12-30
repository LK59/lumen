import type { ByteSource } from "./byteSource";
import { Mp4Refusal } from "./mp4Demux";

/** Un `moof` ou un index de deux mégaoctets tient des centaines de milliers d'entrées ; au-delà, la taille est forgée. */
const MAX_METADATA = 8 * 1024 * 1024;
/** Ce que les fenêtres gardent en mémoire pour un fichier. */
const MAX_WINDOWS = 2 * 1024 * 1024;

export function damaged(detail: string): never {
  throw new Mp4Refusal(`MP4 fragmenté : ${detail}.`);
}

export interface FragmentBox {
  type: string;
  start: number;
  body: number;
  end: number;
}

export function header(bytes: Uint8Array, start: number, limit: number): FragmentBox | null {
  if (bytes.length < 8) return null;
  const fields = new Fields(bytes);
  const size32 = fields.u32();
  const type = fields.tag();
  const size = size32 === 1 ? fields.u64() : size32 || limit - start;
  const end = start + size;
  if (!Number.isSafeInteger(end) || size < fields.at) damaged(`taille de boîte ${type} invalide`);
  return { type, start, body: start + fields.at, end };
}

export function boxes(bytes: Uint8Array): FragmentBox[] {
  const result: FragmentBox[] = [];
  for (let at = 0; at < bytes.length;) {
    if (result.length === 4096) damaged("trop de boîtes imbriquées");
    const box = header(bytes.subarray(at, at + 16), at, bytes.length);
    if (!box || box.end > bytes.length) damaged("boîte imbriquée incomplète");
    result.push(box);
    at = box.end;
  }
  return result;
}

export function body(bytes: Uint8Array, box: FragmentBox): Uint8Array {
  return bytes.subarray(box.body, box.end);
}

/** Chaque champ est borné par sa boîte, même lorsque la suivante tient dans le même tampon. */
export class Fields {
  private readonly view: DataView;
  at = 0;

  constructor(bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get left(): number { return this.view.byteLength - this.at; }

  skip(size: number): void {
    if (size > this.left) damaged("champ au-delà de sa boîte");
    this.at += size;
  }

  u8(): number {
    this.skip(1);
    return this.view.getUint8(this.at - 1);
  }

  u16(): number {
    this.skip(2);
    return this.view.getUint16(this.at - 2);
  }

  u32(): number {
    this.skip(4);
    return this.view.getUint32(this.at - 4);
  }

  i32(): number {
    this.skip(4);
    return this.view.getInt32(this.at - 4);
  }

  u64(): number {
    const value = this.u32() * 2 ** 32 + this.u32();
    if (!Number.isSafeInteger(value)) damaged("entier de 64 bits hors précision");
    return value;
  }

  tag(): string {
    return String.fromCharCode(this.u8(), this.u8(), this.u8(), this.u8());
  }

  full(): { version: number; flags: number } {
    const word = this.u32();
    return { version: word >>> 24, flags: word & 0xffffff };
  }
}

interface Window {
  start: number;
  bytes: Uint8Array;
}

export class FragmentWindows {
  private readonly windows: Window[] = [];
  private bytes = 0;

  get(at: number, length: number): Uint8Array | undefined {
    const index = this.windows.findIndex(({ start, bytes }) => at >= start && at + length <= start + bytes.length);
    if (index < 0) return undefined;
    const [window] = this.windows.splice(index, 1);
    this.windows.push(window);
    return window.bytes.subarray(at - window.start, at - window.start + length);
  }

  put(start: number, bytes: Uint8Array): void {
    this.windows.push({ start, bytes });
    this.bytes += bytes.length;
    while (this.windows.length > 16 || this.bytes > MAX_WINDOWS) this.bytes -= this.windows.shift()!.bytes.length;
  }
}

/**
 * Les en-têtes d'un fichier fragmenté, lus sans les `mdat` qui les séparent.
 *
 * Ce que la source a déjà, ou attend déjà, vient d'elle : pendant la lecture, le `moof` suivant est dans le
 * mégaoctet lu en avance, et le redemander seul coûtait un aller-retour par fragment (30/12/2026). Le reste part par
 * fenêtres de 4 Kio, que les sondes du son, l'index et le lecteur se partagent.
 */
export class FragmentMetadata {
  constructor(
    private readonly source: ByteSource, readonly size: number, private readonly windows: FragmentWindows
  ) {}

  async read(at: number, length: number): Promise<Uint8Array> {
    length = Math.min(length, this.size - at);
    if (at < 0 || length <= 0) return new Uint8Array(0);
    const cached = this.windows.get(at, length);
    if (cached) return cached;
    if (this.source.inHand?.(at, length)) return this.source.read(at, length);
    const count = Math.min(this.size - at, Math.max(length, 4096));
    const bytes = await (this.source.readExactly?.(at, at + count - 1) ?? this.source.read(at, count));
    this.windows.put(at, bytes);
    return bytes.subarray(0, length);
  }

  async box(at: number): Promise<FragmentBox | null> {
    const bytes = await this.read(at, 16);
    if (bytes.length >= 8 && bytes.length < 16 && new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) === 1) return null;
    return header(bytes, at, this.size);
  }

  async payload(box: FragmentBox): Promise<Uint8Array> {
    const length = box.end - box.body;
    if (length > MAX_METADATA) damaged(`boîte ${box.type} démesurée`);
    const bytes = await this.read(box.body, length);
    if (bytes.length !== length) damaged(`boîte ${box.type} tronquée`);
    return bytes;
  }
}
