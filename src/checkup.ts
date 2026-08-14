// The pre-wrap check-up.
//
// Everything a wrap changes about the pixels is decided by four comparisons
// between the source and the target shell. Each one is stated as a number, not
// a reassurance, and each says plainly what the output will contain.

import { decodeBlackLevel, decodeWhiteLevel, type ShellRecord } from "./dng.ts";
import type { PixelSourceInspection } from "./raw-source.ts";

export type Verdict = "ok" | "watch" | "pending" | "blocked";

export interface CheckRow {
  label: string;
  verdict: Verdict;
  source: string;
  shell: string;
  note: string;
}

export interface ShellLevels {
  black: [number, number, number, number] | null;
  white: number | null;
}

export function shellLevels(record: ShellRecord): ShellLevels {
  return {
    black: decodeBlackLevel(record.blackLevel, record.blackLevelRepeatDim, undefined),
    white: decodeWhiteLevel(record.whiteLevel),
  };
}

function range(black: [number, number, number, number] | null, white: number | null): number | null {
  if (!black || !white) return null;
  const span = white - Math.max(...black);
  return span > 0 ? span : null;
}

export function buildCheckup(source: PixelSourceInspection, record: ShellRecord): CheckRow[] {
  const rows: CheckRow[] = [];
  const levels = shellLevels(record);

  const known = source.width > 0 && source.height > 0;
  rows.push({
    label: "尺寸",
    verdict: known ? "ok" : "pending",
    source: known ? `${source.width}×${source.height}` : "解码后确定",
    shell: `${record.width}×${record.height}`,
    note: known
      ? "输出就是源的尺寸，壳的尺寸不构成限制"
      : "压缩 RAW 的可见区由 LibRaw 在解码时给出，输出仍按源尺寸",
  });

  const sourceCfa = source.cfaPatternHex;
  rows.push({
    label: "CFA",
    verdict: sourceCfa ? "ok" : "pending",
    source: sourceCfa ? formatCfa(sourceCfa) : "解码后确定",
    shell: record.cfaPattern ? formatCfa(record.cfaPattern.hex) : "未知",
    note: sourceCfa
      ? "写入源的 CFA，与像素同相位"
      : "解码后取 LibRaw 的 filters，以可见区左上角为原点",
  });

  const shellBits = record.bitsPerSample;
  rows.push({
    label: "位深",
    verdict: "ok",
    source: `${source.bitsPerSample} bit`,
    shell: shellBits ? `${shellBits} bit · ${record.compressionName}` : record.compressionName,
    note: shellBits && shellBits !== 16
      ? `壳原本是 ${shellBits} bit，输出改写成未压缩 16 bit`
      : "输出是未压缩 16 bit，BitsPerSample 随之改写",
  });

  const sourceRange = range(source.blackLevel2x2, source.whiteLevel);
  const shellRange = range(levels.black, levels.white);
  if (!sourceRange || !shellRange) {
    rows.push({
      label: "电平",
      verdict: "pending",
      source: sourceRange ? `${sourceRange} 级` : "解码后确定",
      shell: shellRange ? `${shellRange} 级` : "壳未记录",
      note: shellRange
        ? "解码后按 2×2 CFA 位置线性映射到壳电平"
        : "壳缺少黑/白电平，像素将逐位写入，不做电平对齐",
    });
  } else {
    const lossBits = Math.log2(sourceRange / shellRange);
    const lossy = lossBits > 0.5;
    rows.push({
      label: "电平",
      verdict: lossy ? "watch" : "ok",
      source: `${sourceRange} 级`,
      shell: `${shellRange} 级`,
      note: lossy
        ? `映射到壳电平会压缩动态范围，约丢 ${lossBits.toFixed(1)} bit`
        : "映射到壳电平不丢精度",
    });
  }

  return rows;
}

const CFA_LETTERS = ["R", "G", "B", "C", "M", "Y", "W"];

export function cfaValues(hex: string | null | undefined): number[] | null {
  if (!hex || hex.length !== 8) return null;
  const values: number[] = [];
  for (let index = 0; index < 4; index += 1) {
    const value = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  return values;
}

export function formatCfa(hex: string | null | undefined): string {
  const values = cfaValues(hex);
  if (!values) return "未知";
  return values.map((value) => CFA_LETTERS[value] ?? "?").join("");
}
