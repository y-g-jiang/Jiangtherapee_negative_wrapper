// End-to-end check: decode a real camera RAW, wrap it in a shell, then hand the
// produced DNG back to LibRaw and compare what it reports against what went in.
//
//   node --experimental-strip-types scripts/verify-roundtrip.mjs <raw>...
//
// LibRaw is the reference here on purpose: the point is whether a real parser
// agrees, not whether our own reader round-trips with our own writer.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyDecodedRawShell } from "../src/dng.ts";
import { cropInPlace, planCrop } from "../src/raw-crop.ts";

const ROOT = path.join(import.meta.dirname, "..");
const CODEC_DIR = path.join(ROOT, "public", "codecs");
const SHELL_DIR = path.join(ROOT, "public", "shells");

const imported = await import(pathToFileURL(path.join(CODEC_DIR, "joraw.js")).href);
const codec = await imported.default({
  locateFile: (name) => (name.endsWith("joraw.wasm") ? path.join(CODEC_DIR, "joraw.wasm") : name),
});

let failures = 0;
let checks = 0;

function check(label, actual, expected) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label} = ${JSON.stringify(actual)}${ok ? "" : ` (want ${JSON.stringify(expected)})`}`);
}

function decode(bytes) {
  const raw = new codec.LibRaw();
  try {
    raw.open(bytes, {});
    const image = raw.getRawImage();
    const meta = raw.metadata();
    return { data: image.data, rawWidth: image.width, rawHeight: image.height, meta };
  } finally {
    raw.delete?.();
  }
}

function decodedSource(file, decoded) {
  const { meta } = decoded;
  const plan = planCrop(decoded.data, meta.sizes, meta.levels.effective_black_2x2);
  const cropped = cropInPlace(decoded.data, decoded.rawWidth, plan.left, plan.top, plan.width, plan.height);
  return {
    fileName: path.basename(file),
    fileSize: 0,
    make: meta.camera_make,
    model: meta.camera_model,
    width: plan.width,
    height: plan.height,
    megapixels: (plan.width * plan.height) / 1e6,
    bitsPerSample: 16,
    rawPayloadBytes: cropped.byteLength,
    sourceFormat: "RAW / COMPRESSED",
    decoder: "libraw-wasm",
    cfaPatternHex: meta.cfa.dng_pattern_hex,
    blackLevel2x2: meta.levels.effective_black_2x2,
    whiteLevel: meta.levels.effective_white,
    notes: plan.notes,
    data: cropped.slice(),
  };
}

async function roundTrip(file, shellFile) {
  console.log(`\n=== ${path.basename(file)} -> ${shellFile} ===`);
  const input = fs.readFileSync(file);
  const source = decodedSource(file, decode(new Uint8Array(input.buffer, input.byteOffset, input.byteLength)));
  for (const note of source.notes) console.log(`  note: ${note}`);
  console.log(`  source: ${source.width}x${source.height} cfa=${source.cfaPatternHex} black=${JSON.stringify(source.blackLevel2x2)} white=${source.whiteLevel}`);

  const shellBytes = fs.readFileSync(path.join(SHELL_DIR, shellFile));
  const applied = await applyDecodedRawShell(source, new Blob([shellBytes]));
  const outBytes = new Uint8Array(await applied.blob.arrayBuffer());
  console.log(`  output: ${applied.fileName} (${(outBytes.length / 1e6).toFixed(1)} MB)`);

  const back = decode(outBytes);
  check("LibRaw reads the size we wrote", [back.meta.sizes.width, back.meta.sizes.height], [source.width, source.height]);
  check("LibRaw reads our CFA phase", back.meta.cfa.dng_pattern_hex, source.cfaPatternHex);
  check("LibRaw reads the shell's black", back.meta.levels.effective_black_2x2, applied.levelMapping.shellBlack);
  check("LibRaw reads the shell's white", back.meta.levels.effective_white, applied.levelMapping.shellWhite);
  check("sample count", back.data.length, source.width * source.height);

  // Every pixel must equal the level mapping applied to the source pixel.
  const { sourceBlack, sourceWhite, shellBlack, shellWhite } = applied.levelMapping;
  let mismatches = 0;
  let firstBad = -1;
  for (let index = 0; index < back.data.length; index += 1) {
    const cell = (((index / source.width) | 0) & 1) * 2 + (index % source.width & 1);
    const expected = Math.min(65535, Math.max(0, Math.round(
      ((source.data[index] - sourceBlack[cell]) * (shellWhite - shellBlack[cell])) / (sourceWhite - sourceBlack[cell]) + shellBlack[cell],
    )));
    if (back.data[index] !== expected) {
      mismatches += 1;
      if (firstBad < 0) firstBad = index;
    }
  }
  check("every pixel matches the mapping", mismatches, 0);
  if (firstBad >= 0) {
    console.log(`       first at ${firstBad}: got ${back.data[firstBad]}, source ${source.data[firstBad]}`);
  }
}

const inputs = process.argv.slice(2).filter((value) => value !== "--");
if (!inputs.length) {
  console.error("usage: node --experimental-strip-types scripts/verify-roundtrip.mjs <raw>...");
  process.exit(2);
}
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "public", "catalog.json"), "utf8"));
for (const input of inputs) {
  for (const shell of catalog.shells.map((entry) => entry.file)) {
    await roundTrip(input, shell);
  }
}

console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
