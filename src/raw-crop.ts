// Geometry handling for LibRaw output, kept free of worker globals so it can be
// exercised directly from Node.

export interface CodecSizes {
  raw_width: number;
  raw_height: number;
  width: number;
  height: number;
  top_margin: number;
  left_margin: number;
}

export interface CropPlan {
  left: number;
  top: number;
  width: number;
  height: number;
  notes: string[];
}

// Compacts the visible area into the front of the same buffer. The destination
// index never exceeds the source index, so a forward copy is safe and no second
// full-size allocation is needed.
export function cropInPlace(
  data: Uint16Array,
  rawWidth: number,
  left: number,
  top: number,
  width: number,
  height: number,
): Uint16Array {
  if (left === 0 && top === 0 && width === rawWidth) return data.subarray(0, width * height);
  let destination = 0;
  for (let row = 0; row < height; row += 1) {
    const start = (top + row) * rawWidth + left;
    data.copyWithin(destination, start, start + width);
    destination += width;
  }
  return data.subarray(0, width * height);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

// Some decoders hand back a tile-padded array without narrowing sizes.width to
// the visible area. Real sensor data never sits far below the black level, so
// trailing rows/columns whose median falls under half of it are padding.
export function detectPadding(
  data: Uint16Array,
  width: number,
  height: number,
  black: number,
): { width: number; height: number } {
  const threshold = Math.max(1, black / 2);
  const rowStep = Math.max(1, Math.floor(height / 64));

  let keptWidth = width;
  while (keptWidth > 2) {
    const column = keptWidth - 1;
    const values: number[] = [];
    for (let row = 0; row < height; row += rowStep) values.push(data[row * width + column]);
    if (median(values) >= threshold) break;
    keptWidth -= 1;
  }

  const columnStep = Math.max(1, Math.floor(keptWidth / 64));
  let keptHeight = height;
  while (keptHeight > 2) {
    const row = keptHeight - 1;
    const values: number[] = [];
    for (let column = 0; column < keptWidth; column += columnStep) values.push(data[row * width + column]);
    if (median(values) >= threshold) break;
    keptHeight -= 1;
  }

  // A CFA crop must stay on an even boundary or the mosaic phase shifts.
  return { width: keptWidth - (keptWidth & 1), height: keptHeight - (keptHeight & 1) };
}

// Decides what to keep from the raw array. LibRaw's own visible area wins when
// it has one; the padding scan is only a fallback for decoders that report the
// padded size as the visible size, so a sensor that genuinely fills its raw
// array (e.g. Panasonic RW2) is never trimmed.
export function planCrop(
  data: Uint16Array,
  sizes: CodecSizes,
  blackLevel: number[],
): CropPlan {
  const notes: string[] = [];
  const width = sizes.width || sizes.raw_width;
  const height = sizes.height || sizes.raw_height;

  if (width === sizes.raw_width && height === sizes.raw_height) {
    const black = blackLevel.length ? Math.min(...blackLevel) : 0;
    const detected = detectPadding(data, sizes.raw_width, sizes.raw_height, black);
    if (detected.width < width || detected.height < height) {
      notes.push(`LibRaw 未给出可见区，按边缘统计裁掉 padding：${width}x${height} -> ${detected.width}x${detected.height}`);
      return { left: 0, top: 0, width: detected.width, height: detected.height, notes };
    }
    return { left: 0, top: 0, width, height, notes };
  }

  notes.push(`裁切到 LibRaw 可见区 ${width}x${height}（原始数组 ${sizes.raw_width}x${sizes.raw_height}）`);
  return { left: sizes.left_margin, top: sizes.top_margin, width, height, notes };
}
