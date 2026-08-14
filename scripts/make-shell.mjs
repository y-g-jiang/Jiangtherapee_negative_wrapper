// Turns a DNG into a .dngshell and registers it in public/catalog.json.
//
//   node --experimental-strip-types scripts/make-shell.mjs <dng>... [--license CC0] [--source-url URL]
//
// The shell keeps no image payload at all — neither the RAW nor any preview —
// but it does keep the rest of the metadata, EXIF and GPS included. Anything
// found there is reported, because a shell is meant to be published.

import fs from "node:fs";
import path from "node:path";
import { extractDngShell, inspectDng, TiffReader } from "../src/dng.ts";

const ROOT = path.join(import.meta.dirname, "..");
const SHELL_DIR = path.join(ROOT, "public", "shells");
const CATALOG = path.join(ROOT, "public", "catalog.json");

const args = process.argv.slice(2).filter((value) => value !== "--");
const inputs = [];
let license = null;
let sourceUrl = null;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--license") license = args[++index];
  else if (args[index] === "--source-url") sourceUrl = args[++index];
  else inputs.push(args[index]);
}
if (!inputs.length) {
  console.error("usage: node --experimental-strip-types scripts/make-shell.mjs <dng>... [--license CC0] [--source-url URL]");
  process.exit(2);
}

const PRIVACY_TAGS = [
  [34853, "GPS"],
  [315, "Artist"],
  [33432, "Copyright"],
  [270, "ImageDescription"],
  [50708, "UniqueCameraModel"],
];

function privacyReport(bytes) {
  const reader = new TiffReader(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const root = reader.readIfd(reader.firstIfdOffset);
  const found = [];
  for (const [tag, label] of PRIVACY_TAGS) {
    const entry = reader.tag(root, tag);
    if (!entry) continue;
    let detail = "";
    if (entry.type === 2) {
      try {
        detail = `= ${reader.tagAscii(root, tag, "")}`;
      } catch { /* not printable */ }
    }
    found.push(`${label}${detail}`);
  }
  return found;
}

function slug(value) {
  return String(value).trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

// "LEICA CAMERA AG" + "LEICA Q2" should not become LEICA-CAMERA-AG_LEICA-Q2.
function shellId(make, model) {
  const brand = String(make).trim().split(/\s+/)[0] || "";
  const cleanModel = String(model).trim();
  if (brand && cleanModel.toUpperCase().startsWith(brand.toUpperCase())) return slug(cleanModel);
  return `${slug(brand)}_${slug(cleanModel)}`;
}

const catalog = JSON.parse(fs.readFileSync(CATALOG, "utf8"));
catalog.shells ??= [];
catalog.validations ??= [];

for (const input of inputs) {
  const absolute = path.resolve(input);
  const bytes = fs.readFileSync(absolute);
  const file = new File([bytes], path.basename(absolute));
  // A shell has to be a single-plane Bayer mosaic: linear (3-plane) DNGs and
  // lossy-compressed ones cannot receive another camera's CFA array.
  const probe = new TiffReader(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const probeAnalysis = inspectDng(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), path.basename(absolute));
  const samples = probe.tagUnsigned(probeAnalysis.rawIfd, 277, [1])[0];
  if (samples !== 1 || !probeAnalysis.cfaPatternHex) {
    console.log(`${path.basename(absolute)}`);
    console.log(`  跳过：${probeAnalysis.make} ${probeAnalysis.model} 是 ${samples} 平面` +
      `${probeAnalysis.cfaPatternHex ? "" : "、无 CFAPattern"}（${probeAnalysis.compressionName}，${probeAnalysis.bitsPerSample} bit），不能作为 Bayer 壳`);
    continue;
  }

  const extracted = await extractDngShell(file);
  const { manifest, record, blob, analysis } = extracted;

  const id = shellId(manifest.make, manifest.model);
  const fileName = `${id}.dngshell`;
  fs.writeFileSync(path.join(SHELL_DIR, fileName), Buffer.from(await blob.arrayBuffer()));

  const entry = {
    ...record,
    id,
    file: fileName,
    sourceFileName: path.basename(absolute),
    sourceUrl,
    license,
    removedPreviewBytes: manifest.removedPreviewBytes ?? 0,
    local: undefined,
  };
  delete entry.local;

  const existing = catalog.shells.findIndex((shell) => shell.id === id);
  if (existing >= 0) catalog.shells[existing] = entry;
  else catalog.shells.push(entry);

  const validation = {
    source: path.basename(absolute),
    shell: fileName,
    keptBytesExact: manifest.shellPayloadBytes,
    removedBytesZero: true,
    originalSize: manifest.originalSize,
    packageSize: blob.size,
  };
  const existingValidation = catalog.validations.findIndex((item) => item.shell === fileName);
  if (existingValidation >= 0) catalog.validations[existingValidation] = validation;
  else catalog.validations.push(validation);

  const privacy = privacyReport(bytes);
  console.log(`${fileName}`);
  console.log(`  ${manifest.make} ${manifest.model}  ${analysis.width}x${analysis.height}  CFA ${analysis.cfaPatternHex}  ${analysis.compressionName}/${analysis.storage}`);
  console.log(`  原始 ${(manifest.originalSize / 1e6).toFixed(1)} MB -> 壳 ${(blob.size / 1e6).toFixed(2)} MB` +
    `（剥离 RAW ${(manifest.removedRawBytes / 1e6).toFixed(1)} MB、预览 ${((manifest.removedPreviewBytes ?? 0) / 1e6).toFixed(2)} MB）`);
  console.log(`  black ${JSON.stringify(analysis.blackLevel)} type=${analysis.blackLevelType} repeat=${JSON.stringify(analysis.blackLevelRepeatDim)} white ${JSON.stringify(analysis.whiteLevel)}`);
  const stripped = manifest.strippedTags ?? [];
  if (stripped.length) console.log(`  已从壳中删除: ${stripped.join("、")}`);
  const remaining = privacy.filter((item) => !stripped.some((tag) => item.startsWith(tag)));
  console.log(`  壳内保留的可识别元数据: ${remaining.length ? remaining.join(", ") : "无"}`);
}

catalog.shellCount = catalog.shells.length;
fs.writeFileSync(CATALOG, `${JSON.stringify(catalog, null, 2)}\n`);
console.log(`\ncatalog.json 现有 ${catalog.shellCount} 个壳`);
