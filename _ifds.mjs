import { TiffReader } from "./src/dng.ts";
import fs from "node:fs";
for (const f of process.argv.slice(2)) {
  const b = fs.readFileSync(f);
  const r = new TiffReader(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  console.log(`\n### ${f.split("/").pop()}  ${b.length} bytes`);
  for (const ifd of r.allIfds()) {
    const g = (t, d = []) => { try { return r.tagUnsigned(ifd, t, d); } catch { return d; } };
    const photo = g(262, [-1])[0], sub = g(254, [0])[0], w = g(256)[0], h = g(257)[0], comp = g(259)[0];
    const so = g(273), sc = g(279), to = g(324), tc = g(325);
    const bytes = (sc.length ? sc : tc).reduce((a, v) => a + v, 0);
    const offs = so.length ? so : to;
    const min = offs.length ? Math.min(...offs) : 0, max = offs.length ? Math.max(...offs) : 0;
    const last = offs.length ? max + (sc.length ? sc : tc)[offs.indexOf(max)] : 0;
    console.log(`  ifd@${ifd.offset} photometric=${photo} subfile=${sub} ${w}x${h} comp=${comp} segs=${offs.length} payload=${(bytes/1e6).toFixed(2)}MB span=[${min}, ${last}] contiguous=${last - min === bytes}`);
  }
}
