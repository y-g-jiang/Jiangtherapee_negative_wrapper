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
const RawClass = module.LibRaw || module.JoRaw;
if (!RawClass) throw new Error("LibRaw/JoRaw class not found");

const input = fs.readFileSync(path.resolve(inputPath));
const raw = new RawClass();
try {
  raw.open(new Uint8Array(input.buffer, input.byteOffset, input.byteLength), {});
  const metadata = raw.metadata(true) || {};
  const image = raw.getRawImage();
  const expected = image.width * image.height;
  if (!(image.data instanceof Uint16Array)) throw new Error("getRawImage() did not return Uint16Array");
  if (image.data.length !== expected) {
    throw new Error(`sample count ${image.data.length} != ${image.width}x${image.height}`);
  }
  console.log(JSON.stringify({
    make: metadata.camera_make || "Unknown",
    model: metadata.camera_model || "Unknown",
    width: image.width,
    height: image.height,
    samples: image.data.length,
    bytes: image.data.byteLength,
    firstSamples: Array.from(image.data.slice(0, 8)),
  }, null, 2));
} finally {
  if (typeof raw.delete === "function") raw.delete();
  else if (typeof raw.close === "function") raw.close();
}
