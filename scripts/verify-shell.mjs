// End-to-end verification for the shell/apply path.
//
//   node --experimental-strip-types scripts/verify-shell.mjs
//
// Reads the produced DNG back with a TIFF parser written independently of
// src/dng.ts on purpose: checking the writer with the writer's own reader
// would only prove the two agree with each other.

import fs from "node:fs";
import path from "node:path";
import { applyDecodedRawShell, extractDngShell } from "../src/dng.ts";

const SHELL_DIR = path.join(import.meta.dirname, "..", "public", "shells");

// ---------------------------------------------------------------- tiff reader

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

function readTiff(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const marker = String.fromCharCode(bytes[0], bytes[1]);
  if (marker !== "II" && marker !== "MM") throw new Error("not a TIFF");
  const le = marker === "II";
  const u16 = (o) => view.getUint16(o, le);
  const u32 = (o) => view.getUint32(o, le);
  if (u16(2) !== 42) throw new Error("not classic TIFF");

  const readIfd = (offset) => {
    const count = u16(offset);
    const tags = new Map();
    for (let i = 0; i < count; i += 1) {
      const entry = offset + 2 + i * 12;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const n = u32(entry + 4);
      const size = (TYPE_SIZE[type] || 1) * n;
      const dataOffset = size <= 4 ? entry + 8 : u32(entry + 8);
      const values = [];
      for (let k = 0; k < n; k += 1) {
        if (type === 1 || type === 7 || type === 6 || type === 2) values.push(bytes[dataOffset + k]);
        else if (type === 3) values.push(u16(dataOffset + k * 2));
        else if (type === 4 || type === 13) values.push(u32(dataOffset + k * 4));
        else if (type === 5) values.push(u32(dataOffset + k * 8), u32(dataOffset + k * 8 + 4));
        else if (type === 8) values.push(view.getInt16(dataOffset + k * 2, le));
        else if (type === 9) values.push(view.getInt32(dataOffset + k * 4, le));
        else values.push(null);
      }
      tags.set(tag, { tag, type, count: n, values, dataOffset });
    }
    return { offset, tags, next: u32(offset + 2 + count * 12) };
  };

  const ifds = [];
  const queue = [u32(4)];
  const seen = new Set();
  while (queue.length) {
    const offset = queue.shift();
    if (!offset || seen.has(offset)) continue;
    seen.add(offset);
    const ifd = readIfd(offset);
    ifds.push(ifd);
    if (ifd.next) queue.push(ifd.next);
    const sub = ifd.tags.get(330);
    if (sub) queue.push(...sub.values);
  }
  return { littleEndian: le, ifds };
}

function rawIfdOf(tiff) {
  const candidates = tiff.ifds.filter((ifd) => {
    const photometric = ifd.tags.get(262)?.values[0];
    const subfile = ifd.tags.get(254)?.values[0] ?? 0;
    return (photometric === 32803 || photometric === 34892) && (subfile & 1) === 0;
  });
  if (candidates.length !== 1) throw new Error(`expected 1 raw IFD, got ${candidates.length}`);
  return candidates[0];
}

function readStripSamples(bytes, tiff, ifd) {
  const offset = ifd.tags.get(273).values[0];
  const length = ifd.tags.get(279).values[0];
  const out = new Uint16Array(length / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i += 1) out[i] = view.getUint16(offset + i * 2, tiff.littleEndian);
  return out;
}

// ------------------------------------------------------------------- harness

let failures = 0;
let checks = 0;

function check(label, actual, expected) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures += 1;
    console.log(`  FAIL ${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  } else {
    console.log(`  ok   ${label} = ${JSON.stringify(actual)}`);
  }
}

// Levels are mapped per position of the 2x2 CFA cell. Written out here from
// the spec rather than shared with src/dng.ts, so a change in the implementation
// has to be justified against this statement of intent.
function expectedRescale(value, cell, source, shell) {
  const scaled = Math.round(
    ((value - source.black[cell]) * (shell.white - shell.black[cell])) / (source.white - source.black[cell])
      + shell.black[cell],
  );
  return Math.min(65535, Math.max(0, scaled));
}

async function verifyRescale(shellFile, shellLevels) {
  console.log(`\n=== ${shellFile} <- synthetic with source levels ===`);
  const shellBytes = fs.readFileSync(path.join(SHELL_DIR, shellFile));
  const source = syntheticSource(64, 48, null);
  const sourceLevels = { black: [512, 512, 512, 512], white: 16383 };
  source.blackLevel2x2 = sourceLevels.black;
  source.whiteLevel = sourceLevels.white;
  const original = source.data.slice();

  const applied = await applyDecodedRawShell(source, new Blob([shellBytes]));
  const out = new Uint8Array(await applied.blob.arrayBuffer());
  const tiff = readTiff(out);
  const samples = readStripSamples(out, tiff, rawIfdOf(tiff));

  check("levelMapping reported", applied.levelMapping !== null, true);
  check("shell black used", applied.levelMapping?.shellBlack, shellLevels.black);
  check("shell white used", applied.levelMapping?.shellWhite, shellLevels.white);
  check("source array untouched", Array.from(original.slice(0, 8)), Array.from(source.data.slice(0, 8)));

  let firstBad = -1;
  for (let i = 0; i < samples.length; i += 1) {
    const cell = (((i / 64) | 0) & 1) * 2 + (i % 64 & 1);
    if (samples[i] !== expectedRescale(original[i], cell, sourceLevels, shellLevels)) { firstBad = i; break; }
  }
  check("pixels match the mapping", firstBad, -1);
  if (firstBad >= 0) {
    const cell = (((firstBad / 64) | 0) & 1) * 2 + (firstBad % 64 & 1);
    console.log(`       at ${firstBad} (cell ${cell}): got ${samples[firstBad]}, want ${expectedRescale(original[firstBad], cell, sourceLevels, shellLevels)}`);
  }
}

function syntheticSource(width, height, cfaPatternHex) {
  // A deterministic ramp that is unique per pixel modulo 65536, so any
  // transposition, stride error or truncation shows up as a mismatch.
  const data = new Uint16Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 7 + 1000) & 0xffff;
  return {
    fileName: "synthetic.raw",
    fileSize: data.byteLength,
    make: "Synthetic",
    model: "Ramp",
    width,
    height,
    megapixels: (width * height) / 1e6,
    bitsPerSample: 16,
    rawPayloadBytes: data.byteLength,
    sourceFormat: "SYNTHETIC / NONE",
    decoder: "direct",
    cfaPatternHex,
    blackLevel2x2: null,
    whiteLevel: null,
    data,
  };
}

async function verifyShell(shellFile, { width, height, cfaPatternHex }) {
  console.log(`\n=== ${shellFile} <- synthetic ${width}x${height} ===`);
  const shellBytes = fs.readFileSync(path.join(SHELL_DIR, shellFile));
  const shellBlob = new Blob([shellBytes]);
  const source = syntheticSource(width, height, cfaPatternHex);

  const applied = await applyDecodedRawShell(source, shellBlob);
  const out = new Uint8Array(await applied.blob.arrayBuffer());
  const tiff = readTiff(out);
  const ifd = rawIfdOf(tiff);

  check("ImageWidth", ifd.tags.get(256)?.values[0], width);
  check("ImageLength", ifd.tags.get(257)?.values[0], height);
  check("BitsPerSample", ifd.tags.get(258)?.values[0], 16);
  check("Compression", ifd.tags.get(259)?.values[0], 1);
  check("SamplesPerPixel", ifd.tags.get(277)?.values[0] ?? 1, 1);
  check("StripByteCounts", ifd.tags.get(279)?.values[0], width * height * 2);
  check("RowsPerStrip", ifd.tags.get(278)?.values[0], height);
  check("OpcodeList1 removed", ifd.tags.has(51008), false);
  check("OpcodeList2 removed", ifd.tags.has(51009), false);
  check("OpcodeList3 removed", ifd.tags.has(51022), false);
  if (cfaPatternHex) {
    const cfa = ifd.tags.get(33422);
    const hex = cfa ? cfa.values.map((v) => v.toString(16).padStart(2, "0")).join("") : null;
    check("CFAPattern", hex, cfaPatternHex);
  }

  // The shell's own manifest is an independent statement of what the levels
  // are, so re-extracting the produced DNG must reproduce them exactly.
  const shellManifest = JSON.parse(
    new TextDecoder().decode(shellBytes.subarray(12, 12 + new DataView(shellBytes.buffer, shellBytes.byteOffset).getUint32(8, true))),
  );
  // Published shells store scalars where the extractor produces single-element
  // arrays; both forms exist in the wild, so compare normalised.
  const asArray = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);
  const reExtracted = await extractDngShell(new File([out], "roundtrip.dng"));
  check("re-extract blackLevel", asArray(reExtracted.manifest.raw.blackLevel), asArray(shellManifest.raw.blackLevel));
  check("re-extract whiteLevel", asArray(reExtracted.manifest.raw.whiteLevel), asArray(shellManifest.raw.whiteLevel));

  // The shell's previews must be gone: unreachable and unreferenced. What is
  // left is one IFD0 holding a freshly rendered RGB thumbnail, plus the RAW.
  const root = tiff.ifds[0];
  check("reachable IFD count", tiff.ifds.length, 2);
  check("SubIFDs reduced to the RAW", root.tags.get(330)?.count, 1);
  check("IFD0 is uncompressed RGB", [root.tags.get(262)?.values[0], root.tags.get(259)?.values[0]], [2, 1]);
  check("IFD0 samples/bits", [root.tags.get(277)?.values[0], root.tags.get(258)?.values], [3, [8, 8, 8]]);
  const thumbWidth = root.tags.get(256).values[0];
  const thumbHeight = root.tags.get(257).values[0];
  check("thumbnail byte count", root.tags.get(279).values[0], thumbWidth * thumbHeight * 3);
  check("thumbnail is 2x2-binned source", [thumbWidth, thumbHeight], [width >> 1, height >> 1]);
  const thumbOffset = root.tags.get(273).values[0];
  const thumbBytes = out.subarray(thumbOffset, thumbOffset + thumbWidth * thumbHeight * 3);
  check("thumbnail is not blank", thumbBytes.some((value) => value !== 0 && value !== 255), true);

  const samples = readStripSamples(out, tiff, ifd);
  check("sample count", samples.length, source.data.length);
  let firstBad = -1;
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i] !== source.data[i]) { firstBad = i; break; }
  }
  check("pixels round-trip", firstBad, -1);
  if (firstBad >= 0) {
    console.log(`       first mismatch at ${firstBad}: got ${samples[firstBad]}, want ${source.data[firstBad]}`);
  }
}

await verifyShell("PENTAX_K-r_IMGP4425.dngshell", { width: 64, height: 48, cfaPatternHex: "02010100" });
await verifyShell("DJI_FC6310_DJI_0220.dngshell", { width: 64, height: 48, cfaPatternHex: "00010102" });

// 12-bit shell with a per-position black level, and a 16-bit shell whose black
// level is stored as rationals: the two shapes the decoder has to handle.
await verifyRescale("PENTAX_K-r_IMGP4425.dngshell", { black: [64, 63, 63, 64], white: 4030 });
await verifyRescale("DJI_FC6310_DJI_0220.dngshell", { black: [3198, 3193, 3193, 3198], white: 65535 });

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
