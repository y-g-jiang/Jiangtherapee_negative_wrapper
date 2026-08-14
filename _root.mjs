import { TiffReader } from "./src/dng.ts";
import fs from "node:fs";
const files = fs.readdirSync("public/shells").map((f) => ["shell", "public/shells/" + f]);
files.push(["dng", "C:/Users/bcm18/Downloads/ptc/d2410c15ceba47558d750e4f989946e3.dng"]);
for (const [kind, f] of files) {
  const b = fs.readFileSync(f);
  let buf;
  if (kind === "shell") { const len = b.readUInt32LE(8); buf = b.slice(12 + len); }
  else buf = b;
  const r = new TiffReader(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const root = r.readIfd(r.firstIfdOffset);
  const g = (t) => { const e = r.tag(root, t); return e ? { type: e.type, count: e.count, v: (() => { try { return r.unsignedValues(e); } catch { return "?"; } })() } : null; };
  console.log(f.split("/").pop().padEnd(36), JSON.stringify({
    photometric: g(262)?.v, comp: g(259)?.v, bits: g(258), spp: g(277)?.v,
    wh: [g(256)?.v?.[0], g(257)?.v?.[0]], subifd: g(330)?.count, entries: root.entries.length,
  }));
}
