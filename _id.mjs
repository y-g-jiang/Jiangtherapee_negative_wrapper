import { inspectDng } from "./src/dng.ts";
import fs from "node:fs";
for (const f of process.argv.slice(2)) {
  const b = fs.readFileSync(f);
  try {
    const a = inspectDng(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), f);
    console.log(JSON.stringify({
      file: f.split("/").pop(), size: b.length, make: a.make, model: a.model, ucm: a.uniqueCameraModel,
      wh: [a.width, a.height], bits: a.bitsPerSample, comp: a.compressionName, storage: a.storage,
      segs: a.storageSegmentCount, order: a.byteOrder, cfa: a.cfaPatternHex,
      black: a.blackLevel, blackType: a.blackLevelType, repeat: a.blackLevelRepeatDim, white: a.whiteLevel,
      shellBytes: a.shellBytes, ratio: +(a.shellRatio).toFixed(4),
    }));
  } catch (e) { console.log(JSON.stringify({ file: f, error: e.message })); }
}
