import { shotKelvin, type CameraColor, type Matrix3, type Vector3 } from "./color.ts";
import { generateThumbnail, thumbnailSize, type Thumbnail } from "./preview.ts";

const TYPE_SIZES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
};

const SHELL_MAGIC = new Uint8Array([68, 78, 71, 83, 72, 76, 49, 0]);
const SHELL_HEADER_BYTES = 12;

export interface ByteRange {
  offset: number;
  length: number;
  blobOffset?: number;
}

export interface ShellRecord {
  id: string;
  file: string;
  make: string;
  model: string;
  uniqueCameraModel: string | null;
  sourceFileName: string;
  sourceUrl: string | null;
  license: string | null;
  sourceSha256: string;
  shellSha256: string;
  originalBytes: number;
  rawBytes: number;
  shellPayloadBytes: number;
  packageBytes: number;
  shellRatio: number;
  width: number;
  height: number;
  /** The shell's own BitsPerSample. Output is always rewritten to 16. */
  bitsPerSample?: number;
  compression: number;
  compressionName: string;
  storage: string;
  storageSegmentCount: number;
  byteOrder: "little" | "big";
  cfaPattern: { hex: string } | null;
  blackLevel: number[] | null;
  blackLevelRepeatDim?: number[];
  // Scalar in the published catalog, array when read back off a shell.
  whiteLevel: number[] | number;
  local?: boolean;
}

export interface ShellCatalog {
  format: string;
  shellCount: number;
  shells: ShellRecord[];
  /** Shell ids shown up front; everything else sits behind "更多壳". */
  featured?: string[];
}

interface ShellManifest {
  format: "DNGSHL1";
  sourceFileName: string;
  sourceUrl: string | null;
  license: string | null;
  sourceSha256: string;
  originalSize: number;
  byteOrder: "little" | "big";
  classicTiff: true;
  make: string;
  model: string;
  uniqueCameraModel: string | null;
  raw: {
    ifdOffset: number;
    width: number;
    height: number;
    bitsPerSample: number | number[];
    compression: number;
    compressionName: string;
    photometric: number;
    storage: "strips" | "tiles";
    storageSegmentCount: number;
    payloadBytes: number;
    cfaPattern: { hex: string } | null;
    blackLevel: number[] | null;
    // TIFF type of tag 50714, so a rational black level never has to be
    // guessed from the value count. Absent in the published shells.
    blackLevelType?: number | null;
    blackLevelRepeatDim?: number[];
    whiteLevel: number[] | number;
  };
  removedRanges: ByteRange[];
  keptRanges: Required<ByteRange>[];
  shellPayloadBytes: number;
  removedRawBytes: number;
  /** Preview payloads stripped alongside the RAW. Absent in pre-0.3 shells,
   *  which still carry the previews of the photo they were made from. */
  removedPreviewBytes?: number;
  /** Authorship tags removed from IFD0 when the shell was made. */
  strippedTags?: string[];
}

interface TiffEntry {
  tag: number;
  type: number;
  count: number;
  entryOffset: number;
  valueFieldOffset: number;
}

interface TiffIfd {
  offset: number;
  entries: TiffEntry[];
  nextOffset: number;
  allocatedBytes: number;
}

export interface DngAnalysis {
  fileName: string;
  fileSize: number;
  byteOrder: "little" | "big";
  make: string;
  model: string;
  uniqueCameraModel: string | null;
  rawIfdOffset: number;
  width: number;
  height: number;
  megapixels: number;
  bitsPerSample: number;
  compression: number;
  compressionName: string;
  storage: "strips" | "tiles";
  storageSegmentCount: number;
  rawPayloadBytes: number;
  shellBytes: number;
  shellRatio: number;
  cfaPatternHex: string | null;
  blackLevel: number[] | null;
  blackLevelType: number | null;
  blackLevelRepeatDim: number[];
  whiteLevel: number[];
  rawRanges: ByteRange[];
  /** Main RAW plus every preview payload; what a shell strips out. */
  allImageRanges: ByteRange[];
  previewPayloadBytes: number;
  /** Bytes the TIFF structure points at; what a shell keeps. */
  referencedRanges: ByteRange[];
  cameraColor: CameraColor;
  forwardMatrix1: Matrix3 | null;
  forwardMatrix2: Matrix3 | null;
  reader: TiffReader;
  rawIfd: TiffIfd;
}

export interface ExtractedShell {
  analysis: DngAnalysis;
  manifest: ShellManifest;
  blob: Blob;
  fileName: string;
  record: ShellRecord;
}

export interface AppliedDng {
  blob: Blob;
  fileName: string;
  width: number;
  height: number;
  outputBytes: number;
  targetModel: string;
  /** The thumbnail written into the output, also usable for on-screen preview. */
  thumbnail: { width: number; height: number; rgb: Uint8Array };
  /** What happened to the colour calibration. */
  colorNotes: string[];
  levelMapping: {
    sourceBlack: number[];
    sourceWhite: number;
    shellBlack: number[];
    shellWhite: number;
  } | null;
}

export interface DecodedPixelSource {
  fileName: string;
  fileSize: number;
  make: string;
  model: string;
  width: number;
  height: number;
  megapixels: number;
  bitsPerSample: 16;
  rawPayloadBytes: number;
  sourceFormat: string;
  decoder: "direct" | "libraw-wasm";
  cfaPatternHex: string | null;
  // Black level per position of the 2x2 CFA cell, in row-major visible-area
  // order: (0,0), (0,1), (1,0), (1,1). Deliberately not LibRaw's per-colour
  // cblack order, which cannot be mapped to positions without `filters`.
  blackLevel2x2: [number, number, number, number] | null;
  whiteLevel: number | null;
  /** Needed so the calibration written into the output describes these pixels. */
  cameraColor?: CameraColor | null;
  forwardMatrix1?: Matrix3 | null;
  forwardMatrix2?: Matrix3 | null;
  notes?: string[];
  data: Uint16Array;
}

function assertRange(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function typeSize(type: number): number {
  const size = TYPE_SIZES[type];
  if (!size) throw new Error(`不支持的 TIFF 数据类型 ${type}`);
  return size;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function bytesFromHex(value: string): Uint8Array {
  assertRange(value.length % 2 === 0, "十六进制字节串长度无效");
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function compressionName(value: number): string {
  const names: Record<number, string> = {
    1: "NONE",
    7: "JPEG",
    8: "DEFLATE",
    34892: "JPEG_LOSSY",
    52546: "JPEG_XL",
  };
  return names[value] ?? `TIFF_${value}`;
}

export class TiffReader {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly littleEndian: boolean;
  readonly byteOrder: "little" | "big";
  readonly firstIfdOffset: number;

  constructor(buffer: ArrayBuffer) {
    this.bytes = new Uint8Array(buffer);
    this.view = new DataView(buffer);
    assertRange(this.bytes.length >= 8, "文件小于 TIFF 头部");
    const marker = String.fromCharCode(this.bytes[0], this.bytes[1]);
    assertRange(marker === "II" || marker === "MM", "不是 TIFF/DNG 文件");
    this.littleEndian = marker === "II";
    this.byteOrder = this.littleEndian ? "little" : "big";
    const version = this.u16(2);
    assertRange(version === 42, version === 43 ? "暂不支持 BigTIFF" : `未知 TIFF 版本 ${version}`);
    this.firstIfdOffset = this.u32(4);
  }

  u16(offset: number): number {
    assertRange(offset >= 0 && offset + 2 <= this.bytes.length, `越界读取 u16 @ ${offset}`);
    return this.view.getUint16(offset, this.littleEndian);
  }

  u32(offset: number): number {
    assertRange(offset >= 0 && offset + 4 <= this.bytes.length, `越界读取 u32 @ ${offset}`);
    return this.view.getUint32(offset, this.littleEndian);
  }

  setU16(offset: number, value: number): void {
    this.view.setUint16(offset, value, this.littleEndian);
  }

  setU32(offset: number, value: number): void {
    this.view.setUint32(offset, value, this.littleEndian);
  }

  readIfd(offset: number): TiffIfd {
    assertRange(offset > 0 && offset + 6 <= this.bytes.length, `IFD 偏移无效: ${offset}`);
    const count = this.u16(offset);
    const allocatedBytes = 2 + count * 12 + 4;
    assertRange(offset + allocatedBytes <= this.bytes.length, `IFD @ ${offset} 越界`);
    const entries: TiffEntry[] = [];
    for (let index = 0; index < count; index += 1) {
      const entryOffset = offset + 2 + index * 12;
      entries.push({
        tag: this.u16(entryOffset),
        type: this.u16(entryOffset + 2),
        count: this.u32(entryOffset + 4),
        entryOffset,
        valueFieldOffset: entryOffset + 8,
      });
    }
    return {
      offset,
      entries,
      nextOffset: this.u32(offset + 2 + count * 12),
      allocatedBytes,
    };
  }

  entryDataOffset(entry: TiffEntry): number {
    const byteLength = typeSize(entry.type) * entry.count;
    return byteLength <= 4 ? entry.valueFieldOffset : this.u32(entry.valueFieldOffset);
  }

  entryBytes(entry: TiffEntry): Uint8Array {
    const length = typeSize(entry.type) * entry.count;
    const offset = this.entryDataOffset(entry);
    assertRange(offset >= 0 && offset + length <= this.bytes.length, `标签 ${entry.tag} 数据越界`);
    return this.bytes.slice(offset, offset + length);
  }

  unsignedValues(entry: TiffEntry): number[] {
    const offset = this.entryDataOffset(entry);
    const values: number[] = [];
    for (let index = 0; index < entry.count; index += 1) {
      if (entry.type === 1 || entry.type === 7) values.push(this.bytes[offset + index]);
      else if (entry.type === 3) values.push(this.u16(offset + index * 2));
      else if (entry.type === 4 || entry.type === 13) values.push(this.u32(offset + index * 4));
      else throw new Error(`标签 ${entry.tag} 不是无符号整数类型`);
    }
    return values;
  }

  // BlackLevel (50714) is SHORT, LONG or RATIONAL depending on the vendor: the
  // DJI shells store rationals, the PENTAX shell stores shorts. Rationals are
  // kept as flat numerator/denominator pairs, matching the published shells.
  // ColorMatrix/ForwardMatrix are SRATIONAL; AsShotNeutral is RATIONAL.
  rationalValues(entry: TiffEntry, signed: boolean): number[] | null {
    if (entry.type !== (signed ? 10 : 5)) return null;
    const offset = this.entryDataOffset(entry);
    if (offset + entry.count * 8 > this.bytes.length) return null;
    const values: number[] = [];
    for (let index = 0; index < entry.count; index += 1) {
      const numerator = signed
        ? this.view.getInt32(offset + index * 8, this.littleEndian)
        : this.view.getUint32(offset + index * 8, this.littleEndian);
      const denominator = signed
        ? this.view.getInt32(offset + index * 8 + 4, this.littleEndian)
        : this.view.getUint32(offset + index * 8 + 4, this.littleEndian);
      values.push(denominator ? numerator / denominator : 0);
    }
    return values;
  }

  levelValues(entry: TiffEntry): number[] {
    if (entry.type !== 5) return this.unsignedValues(entry);
    const offset = this.entryDataOffset(entry);
    const values: number[] = [];
    for (let index = 0; index < entry.count * 2; index += 1) {
      values.push(this.u32(offset + index * 4));
    }
    return values;
  }

  tag(ifd: TiffIfd, code: number): TiffEntry | undefined {
    return ifd.entries.find((entry) => entry.tag === code);
  }

  tagUnsigned(ifd: TiffIfd, code: number, fallback: number[] = []): number[] {
    const entry = this.tag(ifd, code);
    return entry ? this.unsignedValues(entry) : fallback;
  }

  tagAscii(ifd: TiffIfd, code: number, fallback: string): string {
    const entry = this.tag(ifd, code);
    if (!entry) return fallback;
    const bytes = this.entryBytes(entry);
    const end = bytes.indexOf(0);
    return new TextDecoder("ascii").decode(end >= 0 ? bytes.slice(0, end) : bytes).trim() || fallback;
  }

  allIfds(): TiffIfd[] {
    const queue = [this.firstIfdOffset];
    const visited = new Set<number>();
    const result: TiffIfd[] = [];
    while (queue.length) {
      const offset = queue.shift()!;
      if (!offset || visited.has(offset)) continue;
      visited.add(offset);
      const ifd = this.readIfd(offset);
      result.push(ifd);
      if (ifd.nextOffset) queue.push(ifd.nextOffset);
      // 330 SubIFDs, 34665 Exif, 34853 GPS, 40965 Interoperability. The last
      // three carry no pixels but their entries own data that a shell must keep.
      for (const pointerTag of [330, 34665, 34853, 40965]) {
        const pointer = this.tag(ifd, pointerTag);
        if (pointer) queue.push(...this.unsignedValues(pointer));
      }
      assertRange(result.length < 128, "IFD 数量异常，已停止解析");
    }
    return result;
  }

  updateEntry(entry: TiffEntry, values: number[]): void {
    let dataLength = 0;
    if (entry.type === 1 || entry.type === 7) dataLength = values.length;
    else if (entry.type === 3) dataLength = values.length * 2;
    else if (entry.type === 4 || entry.type === 13) dataLength = values.length * 4;
    else if (entry.type === 5) dataLength = values.length * 4;
    else throw new Error(`标签 ${entry.tag} 类型 ${entry.type} 暂不支持改写`);
    const expectedValues = entry.type === 5 ? entry.count * 2 : entry.count;
    assertRange(values.length === expectedValues, `标签 ${entry.tag} 的值数量不兼容`);
    const dataOffset = this.entryDataOffset(entry);
    assertRange(dataOffset + dataLength <= this.bytes.length, `标签 ${entry.tag} 写入越界`);
    for (let index = 0; index < values.length; index += 1) {
      if (entry.type === 1 || entry.type === 7) this.bytes[dataOffset + index] = values[index];
      else if (entry.type === 3) this.view.setUint16(dataOffset + index * 2, values[index], this.littleEndian);
      else this.view.setUint32(dataOffset + index * 4, values[index], this.littleEndian);
    }
    if (dataLength < 4 && dataOffset === entry.valueFieldOffset) {
      this.bytes.fill(0, dataOffset + dataLength, dataOffset + 4);
    }
  }

  private sortedByTag(entries: Uint8Array[]): Uint8Array[] {
    return [...entries].sort((a, b) => {
      const av = new DataView(a.buffer, a.byteOffset, a.byteLength).getUint16(0, this.littleEndian);
      const bv = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(0, this.littleEndian);
      return av - bv;
    });
  }

  rewriteIfd(ifd: TiffIfd, entries: Uint8Array[], nextOffset = ifd.nextOffset): void {
    assertRange(entries.length <= ifd.entries.length, "重写后的 IFD 无法放入原空间");
    this.setU16(ifd.offset, entries.length);
    let cursor = ifd.offset + 2;
    for (const entry of this.sortedByTag(entries)) {
      this.bytes.set(entry, cursor);
      cursor += 12;
    }
    this.setU32(cursor, nextOffset);
    cursor += 4;
    this.bytes.fill(0, cursor, ifd.offset + ifd.allocatedBytes);
  }

  // Writes an IFD at a fresh offset instead of in place, which lifts the
  // "no more entries than before" limit. Entry value offsets are absolute, so
  // everything an entry points at stays valid where it is.
  writeIfdAt(offset: number, entries: Uint8Array[], nextOffset: number): void {
    assertRange(offset + 2 + entries.length * 12 + 4 <= this.bytes.length, "IFD 写入越界");
    this.setU16(offset, entries.length);
    let cursor = offset + 2;
    for (const entry of this.sortedByTag(entries)) {
      this.bytes.set(entry, cursor);
      cursor += 12;
    }
    this.setU32(cursor, nextOffset);
  }

  packedEntry(entry: TiffEntry): Uint8Array {
    return this.bytes.slice(entry.entryOffset, entry.entryOffset + 12);
  }

  inlineEntry(tag: number, type: 3 | 4, value: number): Uint8Array {
    const bytes = new Uint8Array(12);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, tag, this.littleEndian);
    view.setUint16(2, type, this.littleEndian);
    view.setUint32(4, 1, this.littleEndian);
    if (type === 3) view.setUint16(8, value, this.littleEndian);
    else view.setUint32(8, value, this.littleEndian);
    return bytes;
  }
}

function rangesFor(reader: TiffReader, ifd: TiffIfd): { mode: "strips" | "tiles"; ranges: ByteRange[] } {
  const stripOffsets = reader.tag(ifd, 273);
  const stripCounts = reader.tag(ifd, 279);
  const tileOffsets = reader.tag(ifd, 324);
  const tileCounts = reader.tag(ifd, 325);
  let mode: "strips" | "tiles";
  let offsets: number[];
  let counts: number[];
  if (stripOffsets && stripCounts) {
    mode = "strips";
    offsets = reader.unsignedValues(stripOffsets);
    counts = reader.unsignedValues(stripCounts);
  } else if (tileOffsets && tileCounts) {
    mode = "tiles";
    offsets = reader.unsignedValues(tileOffsets);
    counts = reader.unsignedValues(tileCounts);
  } else {
    throw new Error("主 RAW IFD 没有完整的 strip/tile 表");
  }
  assertRange(offsets.length === counts.length && offsets.length > 0, "RAW 存储表不一致");
  return { mode, ranges: offsets.map((offset, index) => ({ offset, length: counts[index] })) };
}

// Every image payload in the file, main RAW and previews alike. A shell keeps
// no pixels at all: the previews would otherwise travel with the shell (i.e.
// publish the photo it was made from) and end up as the thumbnail of a file
// whose pixels came from an entirely different camera.
// The calibration a DNG carries for its own sensor: two matrices bracketing a
// pair of illuminants, plus the neutral point of the shot.
export function readMatrixTag(reader: TiffReader, ifd: TiffIfd, tag: number): Matrix3 | null {
  const entry = reader.tag(ifd, tag);
  if (!entry || entry.count !== 9) return null;
  const values = reader.rationalValues(entry, true);
  return values ? (values as Matrix3) : null;
}

export function readCameraColor(reader: TiffReader, ifd: TiffIfd): CameraColor {
  const matrix = (tag: number): Matrix3 | null => readMatrixTag(reader, ifd, tag);
  const neutral = (): Vector3 | null => {
    const entry = reader.tag(ifd, 50728);
    if (!entry || entry.count !== 3) return null;
    const values = reader.rationalValues(entry, false);
    return values && values.every((value) => value > 0) ? (values as Vector3) : null;
  };
  return {
    colorMatrix1: matrix(50721),
    colorMatrix2: matrix(50722),
    illuminant1: reader.tagUnsigned(ifd, 50778, [21])[0],
    illuminant2: reader.tagUnsigned(ifd, 50779, [21])[0],
    asShotNeutral: neutral(),
  };
}

function allImagePayloadRanges(reader: TiffReader, ifds: TiffIfd[]): ByteRange[] {
  const ranges: ByteRange[] = [];
  for (const ifd of ifds) {
    try {
      ranges.push(...rangesFor(reader, ifd).ranges);
    } catch {
      // IFD carries no strip/tile table; nothing to strip out of it.
    }
  }
  return ranges;
}

// Every byte the TIFF structure actually points at: the header, each IFD's
// entry table, and any entry value too large to sit inline. Pixel payloads are
// not in here — a StripOffsets entry's own data is the offset table, not the
// pixels — so this is exactly what a shell needs to keep, and nothing else.
// Tile-aligned padding between tiles is referenced by nothing and drops out,
// which is what keeps a wrapped tiled DNG from inheriting the original's size.
function referencedRanges(reader: TiffReader, ifds: TiffIfd[]): ByteRange[] {
  const ranges: ByteRange[] = [{ offset: 0, length: 8 }];
  for (const ifd of ifds) {
    ranges.push({ offset: ifd.offset, length: ifd.allocatedBytes });
    for (const entry of ifd.entries) {
      const length = typeSize(entry.type) * entry.count;
      if (length <= 4) continue;
      const offset = reader.entryDataOffset(entry);
      if (offset >= 0 && offset + length <= reader.bytes.length) ranges.push({ offset, length });
    }
  }
  return ranges;
}

function mergeRanges(ranges: ByteRange[], fileSize: number): ByteRange[] {
  const merged: ByteRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.offset - b.offset)) {
    assertRange(range.offset >= 0 && range.length >= 0 && range.offset + range.length <= fileSize, "RAW 范围越界");
    const previous = merged.at(-1);
    if (previous && range.offset <= previous.offset + previous.length) {
      previous.length = Math.max(previous.offset + previous.length, range.offset + range.length) - previous.offset;
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function inspectDng(buffer: ArrayBuffer, fileName = "local.dng"): DngAnalysis {
  const reader = new TiffReader(buffer);
  const ifds = reader.allIfds();
  const candidates = ifds.filter((ifd) => {
    const photometric = reader.tagUnsigned(ifd, 262, [-1])[0];
    const newSubfileType = reader.tagUnsigned(ifd, 254, [0])[0];
    return (photometric === 32803 || photometric === 34892) && (newSubfileType & 1) === 0;
  });
  assertRange(candidates.length === 1, `需要恰好一个主 RAW IFD，实际找到 ${candidates.length} 个`);
  const rawIfd = candidates[0];
  const root = reader.readIfd(reader.firstIfdOffset);
  const width = reader.tagUnsigned(rawIfd, 256)[0];
  const height = reader.tagUnsigned(rawIfd, 257)[0];
  const bits = reader.tagUnsigned(rawIfd, 258)[0];
  const compression = reader.tagUnsigned(rawIfd, 259)[0];
  const { mode, ranges } = rangesFor(reader, rawIfd);
  const merged = mergeRanges(ranges, buffer.byteLength);
  const rawPayloadBytes = merged.reduce((sum, range) => sum + range.length, 0);
  const cfaEntry = reader.tag(rawIfd, 33422);
  const blackEntry = reader.tag(rawIfd, 50714);
  const allImageRanges = allImagePayloadRanges(reader, ifds);
  const allImageBytes = mergeRanges(allImageRanges, buffer.byteLength).reduce((sum, range) => sum + range.length, 0);
  return {
    fileName,
    fileSize: buffer.byteLength,
    byteOrder: reader.byteOrder,
    make: reader.tagAscii(root, 271, "Unknown"),
    model: reader.tagAscii(root, 272, "Unknown"),
    uniqueCameraModel: reader.tag(root, 50708) ? reader.tagAscii(root, 50708, "Unknown") : null,
    rawIfdOffset: rawIfd.offset,
    width,
    height,
    megapixels: (width * height) / 1_000_000,
    bitsPerSample: bits,
    compression,
    compressionName: compressionName(compression),
    storage: mode,
    storageSegmentCount: ranges.length,
    rawPayloadBytes,
    shellBytes: buffer.byteLength - rawPayloadBytes,
    shellRatio: (buffer.byteLength - rawPayloadBytes) / buffer.byteLength,
    cfaPatternHex: cfaEntry ? hex(reader.entryBytes(cfaEntry)) : null,
    blackLevel: blackEntry ? reader.levelValues(blackEntry) : null,
    blackLevelType: blackEntry ? blackEntry.type : null,
    blackLevelRepeatDim: reader.tagUnsigned(rawIfd, 50713, []),
    whiteLevel: reader.tagUnsigned(rawIfd, 50717, []),
    rawRanges: ranges,
    allImageRanges,
    previewPayloadBytes: allImageBytes - rawPayloadBytes,
    referencedRanges: mergeRanges(referencedRanges(reader, ifds), buffer.byteLength),
    cameraColor: readCameraColor(reader, root),
    forwardMatrix1: readMatrixTag(reader, root, 50964),
    forwardMatrix2: readMatrixTag(reader, root, 50965),
    reader,
    rawIfd,
  };
}

async function sha256(value: Blob | ArrayBuffer): Promise<string> {
  const buffer = value instanceof Blob ? await value.arrayBuffer() : value;
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return hex(new Uint8Array(digest));
}

// Authorship travels with a shell into every file made from it, and the person
// named is usually not the one wrapping pixels. Dropping the entries also drops
// their data: nothing references it any more, so it never reaches the shell.
const IDENTITY_TAGS = [315, 33432]; // Artist, Copyright

export async function extractDngShell(file: File): Promise<ExtractedShell> {
  const original = await file.arrayBuffer();
  const buffer = original.slice(0);
  const stripped: string[] = [];
  {
    const reader = new TiffReader(buffer);
    const root = reader.readIfd(reader.firstIfdOffset);
    const drop = root.entries.filter((entry) => IDENTITY_TAGS.includes(entry.tag));
    if (drop.length) {
      for (const entry of drop) stripped.push(entry.tag === 315 ? "Artist" : "Copyright");
      reader.rewriteIfd(root, root.entries
        .filter((entry) => !IDENTITY_TAGS.includes(entry.tag))
        .map((entry) => reader.packedEntry(entry)));
    }
  }
  const workingBytes = new Uint8Array(buffer);
  const analysis = inspectDng(buffer, file.name);
  const removed = mergeRanges(analysis.allImageRanges, file.size);
  // Keep only what the structure references, rather than everything that is not
  // a payload: tiled DNGs pad between tiles, and carrying that padding would
  // pin the output file to the original's size for no benefit.
  const kept = analysis.referencedRanges;
  let blobOffset = 0;
  const keptRanges = kept.map((range) => {
    const value = { ...range, blobOffset } as Required<ByteRange>;
    blobOffset += range.length;
    return value;
  });
  const manifest: ShellManifest = {
    format: "DNGSHL1",
    sourceFileName: file.name,
    sourceUrl: null,
    license: null,
    sourceSha256: await sha256(original),
    originalSize: file.size,
    byteOrder: analysis.byteOrder,
    classicTiff: true,
    make: analysis.make,
    model: analysis.model,
    uniqueCameraModel: analysis.uniqueCameraModel,
    raw: {
      ifdOffset: analysis.rawIfdOffset,
      width: analysis.width,
      height: analysis.height,
      bitsPerSample: analysis.bitsPerSample,
      compression: analysis.compression,
      compressionName: analysis.compressionName,
      photometric: analysis.reader.tagUnsigned(analysis.rawIfd, 262)[0],
      storage: analysis.storage,
      storageSegmentCount: analysis.storageSegmentCount,
      payloadBytes: analysis.rawPayloadBytes,
      cfaPattern: analysis.cfaPatternHex ? { hex: analysis.cfaPatternHex } : null,
      blackLevel: analysis.blackLevel,
      blackLevelType: analysis.blackLevelType,
      blackLevelRepeatDim: analysis.blackLevelRepeatDim,
      whiteLevel: analysis.whiteLevel,
    },
    removedRanges: removed,
    keptRanges,
    shellPayloadBytes: blobOffset,
    removedRawBytes: analysis.rawPayloadBytes,
    removedPreviewBytes: analysis.previewPayloadBytes,
    strippedTags: stripped,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const header = new Uint8Array(SHELL_HEADER_BYTES);
  header.set(SHELL_MAGIC);
  new DataView(header.buffer).setUint32(8, manifestBytes.length, true);
  const parts: BlobPart[] = [header, manifestBytes];
  for (const range of kept) parts.push(workingBytes.slice(range.offset, range.offset + range.length));
  const blob = new Blob(parts, { type: "application/x-dng-shell" });
  const fileName = `${file.name.replace(/\.dng$/i, "")}.dngshell`;
  const record: ShellRecord = {
    id: `local-${manifest.sourceSha256.slice(0, 16)}`,
    file: fileName,
    make: analysis.make,
    model: analysis.model,
    uniqueCameraModel: analysis.uniqueCameraModel,
    sourceFileName: file.name,
    sourceUrl: null,
    license: null,
    sourceSha256: manifest.sourceSha256,
    shellSha256: await sha256(blob),
    originalBytes: file.size,
    rawBytes: analysis.rawPayloadBytes,
    shellPayloadBytes: blobOffset,
    packageBytes: blob.size,
    shellRatio: blob.size / file.size,
    width: analysis.width,
    height: analysis.height,
    bitsPerSample: analysis.bitsPerSample,
    compression: analysis.compression,
    compressionName: analysis.compressionName,
    storage: analysis.storage,
    storageSegmentCount: analysis.storageSegmentCount,
    byteOrder: analysis.byteOrder,
    cfaPattern: analysis.cfaPatternHex ? { hex: analysis.cfaPatternHex } : null,
    blackLevel: analysis.blackLevel,
    blackLevelRepeatDim: analysis.blackLevelRepeatDim,
    whiteLevel: manifest.raw.whiteLevel,
    local: true,
  };
  return { analysis, manifest, blob, fileName, record };
}

export async function readShellPackage(blob: Blob): Promise<{ manifest: ShellManifest; payload: Uint8Array }> {
  const data = new Uint8Array(await blob.arrayBuffer());
  assertRange(data.length >= SHELL_HEADER_BYTES, "壳包头部不完整");
  assertRange(SHELL_MAGIC.every((value, index) => data[index] === value), "不是 DNGSHL1 壳包");
  const manifestLength = new DataView(data.buffer).getUint32(8, true);
  const end = SHELL_HEADER_BYTES + manifestLength;
  assertRange(end <= data.length, "壳包 manifest 越界");
  const manifest = JSON.parse(new TextDecoder().decode(data.slice(SHELL_HEADER_BYTES, end))) as ShellManifest;
  assertRange(manifest.format === "DNGSHL1", "壳包版本不兼容");
  return { manifest, payload: data.slice(end) };
}

function collectUncompressedRaw(source: DngAnalysis): Uint8Array {
  assertRange(source.compression === 1, "当前浏览器套壳仅支持 Compression=1 的未压缩源 DNG");
  assertRange(source.bitsPerSample === 16, "当前浏览器套壳仅支持 16 位源 DNG");
  assertRange(source.storage === "strips", "当前浏览器套壳仅支持 strip 源 DNG");
  const expected = source.width * source.height * 2;
  const total = source.rawRanges.reduce((sum, range) => sum + range.length, 0);
  assertRange(total === expected, `RAW payload 为 ${total} 字节，预期 ${expected} 字节`);
  const raw = new Uint8Array(total);
  let cursor = 0;
  for (const range of source.rawRanges) {
    raw.set(source.reader.bytes.subarray(range.offset, range.offset + range.length), cursor);
    cursor += range.length;
  }
  return raw;
}

function swapUint16Bytes(bytes: Uint8Array): void {
  for (let index = 0; index < bytes.length; index += 2) {
    const value = bytes[index];
    bytes[index] = bytes[index + 1];
    bytes[index + 1] = value;
  }
}

const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x0102]).buffer)[0] === 0x02;

type Levels2x2 = [number, number, number, number];

interface LevelMapping {
  sourceBlack: Levels2x2;
  sourceWhite: number;
  shellBlack: Levels2x2;
  shellWhite: number;
}

// A rational BlackLevel has an even value count, a positive denominator in
// every odd slot, and twice as many values as cells. Only needed for shells
// written before blackLevelType was recorded.
function looksRational(values: number[], repeatDim: number[] | undefined): boolean {
  if (values.length % 2 !== 0) return false;
  for (let index = 1; index < values.length; index += 2) {
    if (!(values[index] > 0)) return false;
  }
  if (repeatDim && repeatDim.length === 2) return values.length === 2 * repeatDim[0] * repeatDim[1];
  return values.length === 2 || values.length === 8;
}

// Expands BlackLevel + BlackLevelRepeatDim to one value per position of the
// 2x2 CFA cell, in row-major order.
export function decodeBlackLevel(
  values: number[] | null | undefined,
  repeatDim: number[] | undefined,
  type: number | null | undefined,
): Levels2x2 | null {
  if (!values || values.length === 0) return null;
  let numbers = values;
  if (type === 5 || (type == null && looksRational(values, repeatDim))) {
    numbers = [];
    for (let index = 0; index < values.length; index += 2) numbers.push(values[index] / values[index + 1]);
  }
  let rows: number;
  let cols: number;
  if (repeatDim && repeatDim.length === 2 && repeatDim[0] * repeatDim[1] === numbers.length) {
    [rows, cols] = repeatDim;
  } else if (numbers.length === 1) {
    rows = 1;
    cols = 1;
  } else if (numbers.length === 2) {
    rows = 1;
    cols = 2;
  } else if (numbers.length === 4) {
    rows = 2;
    cols = 2;
  } else {
    return null;
  }
  const at = (row: number, col: number) => numbers[(row % rows) * cols + (col % cols)];
  return [at(0, 0), at(0, 1), at(1, 0), at(1, 1)];
}

export function decodeWhiteLevel(value: number[] | number | null | undefined): number | null {
  const values = Array.isArray(value) ? value : value == null ? [] : [value];
  for (const item of values) {
    const number = Number(item);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

// Writes the CFA array in the shell's byte order, optionally rescaling each
// 2x2 cell position from the source's levels onto the shell's. Fused into a
// single pass so a 100 MP frame never needs a third full-size buffer, and
// never mutates the caller's array (re-applying a shell must be repeatable).
function encodeRawBytes(
  data: Uint16Array,
  width: number,
  byteOrder: "little" | "big",
  mapping: LevelMapping | null,
  gain: [number, number, number, number] | null,
): Uint8Array {
  const bytes = new Uint8Array(data.length * 2);
  const little = byteOrder === "little";
  const lowOffset = little ? 0 : 1;
  const highOffset = little ? 1 : 0;

  if (!mapping) {
    if (gain) throw new Error("施加通道增益需要已知的黑白电平");
    for (let index = 0; index < data.length; index += 1) {
      const value = data[index];
      bytes[index * 2 + lowOffset] = value & 0xff;
      bytes[index * 2 + highOffset] = value >>> 8;
    }
    return bytes;
  }

  const scale: number[] = [];
  for (let cell = 0; cell < 4; cell += 1) {
    const span = mapping.sourceWhite - mapping.sourceBlack[cell];
    assertRange(span > 0, `源白电平 ${mapping.sourceWhite} 不大于黑电平 ${mapping.sourceBlack[cell]}`);
    scale.push((mapping.shellWhite - mapping.shellBlack[cell]) / span);
  }

  const height = data.length / width;
  let index = 0;
  for (let y = 0; y < height; y += 1) {
    const rowCell = (y & 1) * 2;
    for (let x = 0; x < width; x += 1, index += 1) {
      const cell = rowCell + (x & 1);
      // Gain acts on the black-subtracted linear value, before it is placed in
      // the shell's level range.
      const linear = (data[index] - mapping.sourceBlack[cell]) * (gain ? gain[cell] : 1);
      const scaled = Math.round(linear * scale[cell] + mapping.shellBlack[cell]);
      const value = scaled < 0 ? 0 : scaled > 65535 ? 65535 : scaled;
      bytes[index * 2 + lowOffset] = value & 0xff;
      bytes[index * 2 + highOffset] = value >>> 8;
    }
  }
  return bytes;
}

export async function decodeUncompressedDngSource(file: File): Promise<DecodedPixelSource> {
  const buffer = await file.arrayBuffer();
  const analysis = inspectDng(buffer, file.name);
  const rawBytes = collectUncompressedRaw(analysis);
  if ((analysis.byteOrder === "little") !== HOST_IS_LITTLE_ENDIAN) swapUint16Bytes(rawBytes);
  const data = new Uint16Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength / 2);
  return {
    fileName: file.name,
    fileSize: file.size,
    make: analysis.make,
    model: analysis.model,
    width: analysis.width,
    height: analysis.height,
    megapixels: analysis.megapixels,
    bitsPerSample: 16,
    rawPayloadBytes: data.byteLength,
    sourceFormat: "DNG / NONE",
    decoder: "direct",
    cfaPatternHex: analysis.cfaPatternHex,
    blackLevel2x2: decodeBlackLevel(analysis.blackLevel, analysis.blackLevelRepeatDim, analysis.blackLevelType),
    whiteLevel: decodeWhiteLevel(analysis.whiteLevel),
    cameraColor: analysis.cameraColor,
    forwardMatrix1: analysis.forwardMatrix1,
    forwardMatrix2: analysis.forwardMatrix2,
    data,
  };
}

function patchGeometry(reader: TiffReader, rawIfd: TiffIfd, source: DecodedPixelSource): void {
  const widthEntry = reader.tag(rawIfd, 256);
  const heightEntry = reader.tag(rawIfd, 257);
  if (widthEntry) reader.updateEntry(widthEntry, [source.width]);
  if (heightEntry) reader.updateEntry(heightEntry, [source.height]);

  const cropOrigin = reader.tag(rawIfd, 50719);
  if (cropOrigin) reader.updateEntry(cropOrigin, cropOrigin.type === 5 ? [0, 1, 0, 1] : [0, 0]);
  const cropSize = reader.tag(rawIfd, 50720);
  if (cropSize) {
    reader.updateEntry(
      cropSize,
      cropSize.type === 5 ? [source.width, 1, source.height, 1] : [source.width, source.height],
    );
  }
  const activeArea = reader.tag(rawIfd, 50829);
  if (activeArea) reader.updateEntry(activeArea, [0, 0, source.height, source.width]);
  if (source.cfaPatternHex) {
    const targetCfa = reader.tag(rawIfd, 33422);
    const sourceCfa = bytesFromHex(source.cfaPatternHex);
    if (targetCfa) {
      assertRange(targetCfa.count === sourceCfa.length, "源与目标 CFA 周期不兼容");
      reader.updateEntry(targetCfa, Array.from(sourceCfa));
    }
  }
}

function rewriteRawStorage(reader: TiffReader, rawIfd: TiffIfd, stripOffset: number, source: DecodedPixelSource, rawBytes: number): void {
  const samplesPerPixel = reader.tagUnsigned(rawIfd, 277, [1])[0];
  assertRange(samplesPerPixel === 1, `目标壳每像素 ${samplesPerPixel} 个采样，当前只支持单平面 CFA 壳`);

  // 258 must be rewritten: we always emit uncompressed 16-bit samples, while a
  // shell may come from a 12- or 14-bit source. Leaving the shell's value makes
  // a parser read the strip as packed data and shred the whole frame.
  // 51008/51009 are the shell camera's lens and defect corrections; they do not
  // apply to another camera's pixels.
  const removed = new Set([258, 259, 273, 278, 279, 322, 323, 324, 325, 51008, 51009, 51022]);
  const entries = rawIfd.entries.filter((entry) => !removed.has(entry.tag)).map((entry) => reader.packedEntry(entry));
  entries.push(reader.inlineEntry(258, 3, 16));
  entries.push(reader.inlineEntry(259, 3, 1));
  entries.push(reader.inlineEntry(273, 4, stripOffset));
  entries.push(reader.inlineEntry(278, 4, source.height));
  entries.push(reader.inlineEntry(279, 4, rawBytes));
  reader.rewriteIfd(rawIfd, entries);
}

const RATIONAL_DENOMINATOR = 1000000;

function writeRationalEntry(
  reader: TiffReader,
  ifd: TiffIfd,
  tag: number,
  values: number[],
  signed: boolean,
): boolean {
  const entry = reader.tag(ifd, tag);
  if (!entry || entry.count !== values.length) return false;
  if (entry.type !== (signed ? 10 : 5)) return false;
  const offset = reader.entryDataOffset(entry);
  if (offset + values.length * 8 > reader.bytes.length) return false;
  for (let index = 0; index < values.length; index += 1) {
    const numerator = Math.round(values[index] * RATIONAL_DENOMINATOR);
    if (signed) reader.view.setInt32(offset + index * 8, numerator, reader.littleEndian);
    else reader.view.setUint32(offset + index * 8, Math.max(0, numerator), reader.littleEndian);
    reader.view.setUint32(offset + index * 8 + 4, RATIONAL_DENOMINATOR, reader.littleEndian);
  }
  return true;
}

export interface ColorCalibration {
  /** Tags written into the output, for reporting. */
  written: string[];
  /** Shell tags dropped because the source has no counterpart. */
  dropped: number[];
  kelvin: number;
}

// DNG's colour chain has two halves, and they belong to different cameras here:
//
//   ColorMatrix / ForwardMatrix   camera calibration — describes a sensor's
//                                 spectral response, so it must describe the
//                                 pixels actually present in the file
//   HueSatMap / LookTable / curve style — operates in profile space, unrelated
//                                 to which sensor produced the data
//
// So the calibration follows the pixels (source) while the style stays with the
// shell (target). Nothing in the mosaic is touched, which is what keeps this
// free of the false colour any cross-channel pixel transform would introduce.
function writeCalibration(
  reader: TiffReader,
  root: TiffIfd,
  source: CameraColor,
  sourceForward: { forward1: Matrix3 | null; forward2: Matrix3 | null },
): ColorCalibration {
  const written: string[] = [];
  const dropped: number[] = [];

  // A single-calibration source (every vendor RAW, via LibRaw's table) must
  // fill both slots: leaving the shell's other matrix in place would have a
  // converter interpolate between two different cameras.
  const single = source.colorMatrix1 && source.colorMatrix2
    ? null
    : source.colorMatrix2 ?? source.colorMatrix1;
  const matrices: [number, Matrix3 | null, string][] = [
    [50721, single ?? source.colorMatrix1, "ColorMatrix1"],
    [50722, single ?? source.colorMatrix2, "ColorMatrix2"],
    [50964, sourceForward.forward1, "ForwardMatrix1"],
    [50965, sourceForward.forward2, "ForwardMatrix2"],
  ];
  for (const [tag, values, label] of matrices) {
    if (values) {
      if (writeRationalEntry(reader, root, tag, Array.from(values), true)) written.push(label);
    } else if ((tag === 50964 || tag === 50965) && reader.tag(root, tag)) {
      // A ForwardMatrix belonging to the shell would be applied to the source's
      // native space. Dropping it makes a converter fall back to inv(ColorMatrix),
      // which is correct here; the style tables are unaffected either way.
      dropped.push(tag);
    }
  }

  if (source.asShotNeutral
    && writeRationalEntry(reader, root, 50728, Array.from(source.asShotNeutral), false)) {
    written.push("AsShotNeutral");
  }

  const illuminant1 = reader.tag(root, 50778);
  if (illuminant1) reader.updateEntry(illuminant1, [source.illuminant1]);
  const illuminant2 = reader.tag(root, 50779);
  if (illuminant2) reader.updateEntry(illuminant2, [source.illuminant2]);

  if (single) written.push("（源只有一份标定，两个光源槽填同一矩阵）");
  return { written, dropped, kelvin: shotKelvin(source) };
}

function readAsShotNeutral(reader: TiffReader): [number, number, number] | null {
  const root = reader.readIfd(reader.firstIfdOffset);
  const entry = reader.tag(root, 50728);
  if (!entry || entry.count !== 3 || entry.type !== 5) return null;
  const offset = reader.entryDataOffset(entry);
  const values: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    const denominator = reader.u32(offset + index * 8 + 4);
    values.push(denominator ? reader.u32(offset + index * 8) / denominator : 0);
  }
  return values.every((value) => value > 0) ? [values[0], values[1], values[2]] : null;
}

// Points IFD0 at the freshly rendered thumbnail, drops the stale digests, and
// reduces SubIFDs to the single RAW IFD so the shell's other previews — whose
// payloads no longer exist — can no longer be reached.
//
// The rebuilt IFD0 usually needs more entries than the shell's had (a JPEG
// thumbnail carries no RowsPerStrip, for instance), so it is written at a fresh
// offset and the TIFF header is repointed rather than squeezed in place.
function relocateRootIfd(
  reader: TiffReader,
  targetOffset: number,
  rawIfdOffset: number,
  thumbnail: Thumbnail | null,
  thumbnailOffset: number,
  dropTags: number[] = [],
): void {
  const root = reader.readIfd(reader.firstIfdOffset);
  assertRange(root.offset !== rawIfdOffset, "壳的 IFD0 就是主 RAW IFD，暂不支持这种结构");

  const removed = new Set([
    330,                      // rebuilt to point at the RAW IFD alone
    50781, 50972, 51111,      // digests invalidated by new pixels
    ...dropTags,
  ]);
  if (thumbnail) {
    // Geometry and storage of the thumbnail itself, plus the YCbCr tags that a
    // JPEG thumbnail leaves behind and that make no sense for RGB data.
    for (const tag of [256, 257, 259, 262, 273, 278, 279, 529, 530, 531, 532]) removed.add(tag);
  }

  const entries = root.entries.filter((entry) => !removed.has(entry.tag)).map((entry) => reader.packedEntry(entry));
  if (thumbnail) {
    entries.push(reader.inlineEntry(256, 4, thumbnail.width));
    entries.push(reader.inlineEntry(257, 4, thumbnail.height));
    entries.push(reader.inlineEntry(259, 3, 1));
    entries.push(reader.inlineEntry(262, 3, 2));
    entries.push(reader.inlineEntry(273, 4, thumbnailOffset));
    entries.push(reader.inlineEntry(278, 4, thumbnail.height));
    entries.push(reader.inlineEntry(279, 4, thumbnail.rgb.length));
  }
  entries.push(reader.inlineEntry(330, 4, rawIfdOffset));

  // Any IFD chained after IFD0 would still describe a preview whose bytes are
  // gone, so the chain ends here.
  reader.writeIfdAt(targetOffset, entries, 0);
  reader.setU32(4, targetOffset);
}

// Upper bound for the relocated IFD0. The shell's own IFD0 sits before the
// first stripped payload, so the front of the shell payload is still a valid
// TIFF prefix and its entry count can be read directly.
function rootIfdReserve(payload: Uint8Array): number {
  let entries = 64;
  try {
    const prefix = payload.slice(0, Math.min(payload.length, 1 << 18));
    const reader = new TiffReader(prefix.buffer as ArrayBuffer);
    entries = reader.readIfd(reader.firstIfdOffset).entries.length;
  } catch {
    // Fall back to a generous allowance; the cost of being wrong is bytes.
  }
  return 2 + (entries + 8) * 12 + 4;
}

export async function applyDecodedRawShell(source: DecodedPixelSource, shellBlob: Blob): Promise<AppliedDng> {
  assertRange(source.data.length === source.width * source.height, "解码后的 RAW 样本数与尺寸不一致");
  const { manifest, payload } = await readShellPackage(shellBlob);

  // The shell's colour profile, matrices and levels stay as they are; the
  // pixels are mapped onto the shell's black/white points instead. Skipped
  // when either side's levels are unknown, which leaves the pixels verbatim.
  const shellBlack = decodeBlackLevel(manifest.raw.blackLevel, manifest.raw.blackLevelRepeatDim, manifest.raw.blackLevelType);
  const shellWhite = decodeWhiteLevel(manifest.raw.whiteLevel);
  const mapping: LevelMapping | null = source.blackLevel2x2 && source.whiteLevel && shellBlack && shellWhite
    ? { sourceBlack: source.blackLevel2x2, sourceWhite: source.whiteLevel, shellBlack, shellWhite }
    : null;

  // Pixels are written untouched: the calibration is what changes.
  const raw = encodeRawBytes(source.data, source.width, manifest.byteOrder, mapping, null);

  // Kept bytes must stay at their original offsets — IFD entries point at them
  // absolutely — so the output only has to reach the end of the last kept byte.
  // Everything past that was payload and is replaced by what we append.
  const baseSize = manifest.keptRanges.reduce((end, range) => Math.max(end, range.offset + range.length), 0);

  // Layout: shell bytes, then the regenerated thumbnail, then the CFA strip.
  // The thumbnail's size follows from the source geometry alone, so the output
  // can be sized before the pixels are rendered.
  const size = thumbnailSize(source.width, source.height);
  const thumbnailBytes = size.width * size.height * 3;
  const rootOffset = (baseSize + 3) & ~3;
  const thumbnailOffset = (rootOffset + rootIfdReserve(payload) + 3) & ~3;
  const stripOffset = (thumbnailOffset + thumbnailBytes + 3) & ~3;
  const output = new Uint8Array(stripOffset + raw.length);
  for (const range of manifest.keptRanges) {
    if (range.offset >= baseSize) continue;
    const length = Math.min(range.length, baseSize - range.offset);
    output.set(payload.subarray(range.blobOffset, range.blobOffset + length), range.offset);
  }
  output.set(raw, stripOffset);

  const reader = new TiffReader(output.buffer);
  const rawIfd = reader.readIfd(manifest.raw.ifdOffset);

  // The shell's white balance is what a converter will apply to these pixels,
  // so the thumbnail uses it too and ends up agreeing with the final render.
  const thumbnail = generateThumbnail({
    data: source.data,
    width: source.width,
    height: source.height,
    cfaPatternHex: source.cfaPatternHex,
    blackLevel2x2: source.blackLevel2x2,
    whiteLevel: source.whiteLevel,
    asShotNeutral: readAsShotNeutral(reader),
  });
  assertRange(thumbnail.rgb.length === thumbnailBytes, "缩略图尺寸与预留空间不一致");
  output.set(thumbnail.rgb, thumbnailOffset);

  patchGeometry(reader, rawIfd, source);
  rewriteRawStorage(reader, rawIfd, stripOffset, source, raw.length);

  const colorNotes: string[] = [];
  let dropTags: number[] = [];
  if (source.cameraColor && (source.cameraColor.colorMatrix1 || source.cameraColor.colorMatrix2)) {
    const calibration = writeCalibration(
      reader,
      reader.readIfd(reader.firstIfdOffset),
      source.cameraColor,
      { forward1: source.forwardMatrix1 ?? null, forward2: source.forwardMatrix2 ?? null },
    );
    dropTags = calibration.dropped;
    colorNotes.push(`标定改为源相机的（拍摄色温约 ${calibration.kelvin.toFixed(0)} K）：${calibration.written.join("、")}`);
    colorNotes.push(calibration.dropped.length
      ? "源没有 ForwardMatrix，已移除壳的那一份，转换器回退到 inv(ColorMatrix)；壳的风格表（HueSatMap / LookTable / 色调曲线）保留"
      : "壳的风格表（HueSatMap / LookTable / 色调曲线）保留，像素一个字节未动");
  } else {
    colorNotes.push("源没有色彩标定，保留壳的标定；颜色会按壳相机的光谱响应解释");
  }

  relocateRootIfd(reader, rootOffset, manifest.raw.ifdOffset, thumbnail, thumbnailOffset, dropTags);

  const outputAnalysis = inspectDng(output.buffer, "output.dng");
  assertRange(outputAnalysis.width === source.width && outputAnalysis.height === source.height, "输出尺寸回读失败");
  assertRange(outputAnalysis.rawPayloadBytes === raw.length, "输出 RAW 字节数回读失败");
  const target = manifest.uniqueCameraModel || `${manifest.make} ${manifest.model}`;
  const safeTarget = target.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const sourceStem = source.fileName.replace(/\.[^.]+$/, "");
  return {
    blob: new Blob([output], { type: "image/x-adobe-dng" }),
    fileName: `${sourceStem}_in_${safeTarget}_shell.dng`,
    width: source.width,
    height: source.height,
    outputBytes: output.length,
    targetModel: target,
    thumbnail: { width: thumbnail.width, height: thumbnail.height, rgb: thumbnail.rgb },
    colorNotes,
    levelMapping: mapping
      ? { sourceBlack: mapping.sourceBlack, sourceWhite: mapping.sourceWhite, shellBlack: mapping.shellBlack, shellWhite: mapping.shellWhite }
      : null,
  };
}

export async function applyDngShell(sourceFile: File, shellBlob: Blob): Promise<AppliedDng> {
  return applyDecodedRawShell(await decodeUncompressedDngSource(sourceFile), shellBlob);
}
