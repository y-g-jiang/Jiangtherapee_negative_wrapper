import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const inputPath = process.argv.slice(2).find((value) => value !== "--");
if (!inputPath) {
  console.error("Usage: pnpm smoke:codec -- <input.raw>");
  process.exit(2);
}

const root = path.resolve(import.meta.dirname, "..");
const jsPath = path.join(root, "public", "codecs", "joraw.js");
const wasmPath = path.join(root, "public", "codecs", "joraw.wasm");
const imported = await import(pathToFileURL(jsPath).href);
const module = await imported.default({
  locateFile: (name) => name.endsWith("joraw.wasm") ? wasmPath : name,
});
const RawClass = module.LibRaw;
if (!RawClass) throw new Error("LibRaw class not found");

const input = fs.readFileSync(path.resolve(inputPath));
const raw = new RawClass();
try {
  raw.open(new Uint8Array(input.buffer, input.byteOffset, input.byteLength), {});
  const image = raw.getRawImage();
  const metadata = raw.metadata();
  const sizes = metadata.sizes;

  if (!(image.data instanceof Uint16Array)) throw new Error("getRawImage() did not return Uint16Array");
  if (image.data.length !== image.width * image.height) {
    throw new Error(`sample count ${image.data.length} != ${image.width}x${image.height}`);
  }
  // getRawImage() hands back the stored array; the visible area is a sub-rect
  // of it, so anything larger means the two disagree about the geometry.
  if (sizes.width > sizes.raw_width || sizes.height > sizes.raw_height) {
    throw new Error(`visible ${sizes.width}x${sizes.height} exceeds raw ${sizes.raw_width}x${sizes.raw_height}`);
  }
  if (!metadata.cfa.bayer) {
    console.warn(`warning: not a 3-colour Bayer mosaic (${metadata.cfa.reason}); cannot be wrapped in a Bayer shell`);
  }

  console.log(JSON.stringify({
    libraw: module.librawVersion(),
    make: metadata.camera_make || "Unknown",
    model: metadata.camera_model || "Unknown",
    raw: [sizes.raw_width, sizes.raw_height],
    visible: [sizes.width, sizes.height],
    margins: [sizes.left_margin, sizes.top_margin],
    cfa: metadata.cfa.dng_pattern_hex ?? null,
    black: metadata.levels.effective_black_2x2,
    white: metadata.levels.effective_white,
    samples: image.data.length,
    firstSamples: Array.from(image.data.slice(0, 8)),
  }, null, 2));
} finally {
  raw.delete?.();
}
