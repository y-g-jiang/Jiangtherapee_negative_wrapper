// Applying a 3x3 colour matrix to mosaiced data.
//
// The hard part is not the matrix, it is that every pixel carries one channel
// while the matrix needs three — and that whatever we do here is later read by
// a demosaic algorithm which assumes the channels share their high frequencies
// (the "constant colour difference" premise behind AHD/AMaZE/RCD/LMMSE).
//
// Three strategies, kept side by side so the choice can be settled by looking
// at real demosaiced output rather than by argument:
//
//   per-pixel  interpolate the two missing channels, transform, keep the
//              channel this site actually sampled. Faithful to the matrix, but
//              each channel's high frequency ends up scaled by its own diagonal
//              term, which is exactly the premise demosaic relies on.
//   cell       one RGB triple per 2x2 cell; greens keep their ratio to the cell
//              mean so luminance detail survives, chroma resolution halves.
//   lowfreq    transform only the low-frequency content and add the correction
//              to the untouched original value. Flat areas match the matrix
//              exactly; detail keeps its original amplitude in every channel.

import type { Matrix3 } from "./color.ts";

export type MosaicStrategy = "per-pixel" | "cell" | "lowfreq";

export type Levels2x2 = [number, number, number, number];

export interface TransferInput {
  data: Uint16Array;
  width: number;
  height: number;
  /** DNG CFAPattern values (0=R, 1=G, 2=B) for the 2x2 cell, row-major. */
  cfa: [number, number, number, number];
  black: Levels2x2;
  white: number;
  matrix: Matrix3;
  strategy: MosaicStrategy;
  /** Target levels. Writing straight into them keeps this a single quantisation
   *  step — normalising to 16 bit first and remapping afterwards rounds twice,
   *  and the extra rounding alone shows up as chroma noise after demosaic. */
  outBlack: Levels2x2;
  outWhite: number;
  /** Box-blur radius applied in cell resolution before upsampling. 0 keeps the
   *  plain 2x2 binning, whose upsampling steps are themselves structure that the
   *  correction term would amplify. */
  lowpassRadius?: number;
}

export function transferMosaic(input: TransferInput): Uint16Array {
  const { data, width, height, cfa, black, white, matrix, strategy, outBlack, outWhite } = input;
  const lowpassRadius = input.lowpassRadius ?? 0;
  const span: Levels2x2 = [
    white - black[0],
    white - black[1],
    white - black[2],
    white - black[3],
  ];
  for (const value of span) {
    if (!(value > 0)) throw new Error("白电平不大于黑电平，无法归一化");
  }

  const norm = (index: number, cell: number) => (data[index] - black[cell]) / span[cell];
  const out = new Uint16Array(data.length);
  const store = (index: number, value: number, cell: number) => {
    const level = value * (outWhite - outBlack[cell]) + outBlack[cell];
    out[index] = level <= 0 ? 0 : level >= 65535 ? 65535 : Math.round(level);
  };

  // Odd dimensions leave a trailing row/column outside any 2x2 cell. Seeding
  // every pixel with its untransformed value means such a strip is merely
  // uncorrected rather than zero — a black edge would otherwise dominate any
  // measurement made on the result.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const cell = (y & 1) * 2 + (x & 1);
      store(index, norm(index, cell), cell);
    }
  }

  if (strategy === "cell") {
    transferByCell(width, height, cfa, norm, matrix, store);
    return out;
  }

  const lowpass = buildLowpass(width, height, cfa, norm, lowpassRadius);
  if (strategy === "lowfreq") {
    transferLowFrequency(width, height, cfa, norm, matrix, lowpass, store);
    return out;
  }
  transferPerPixel(width, height, cfa, norm, matrix, lowpass, store);
  return out;
}

// ---------------------------------------------------------------- strategies

function transferByCell(
  width: number,
  height: number,
  cfa: [number, number, number, number],
  norm: (index: number, cell: number) => number,
  matrix: Matrix3,
  store: (index: number, value: number, cell: number) => void,
): void {
  const cellsWide = width >> 1;
  const cellsHigh = height >> 1;
  for (let cellY = 0; cellY < cellsHigh; cellY += 1) {
    for (let cellX = 0; cellX < cellsWide; cellX += 1) {
      const base = cellY * 2 * width + cellX * 2;
      const indices = [base, base + 1, base + width, base + width + 1];
      const rgb: [number, number, number] = [0, 0, 0];
      const counts = [0, 0, 0];
      const values = [0, 0, 0, 0];
      for (let position = 0; position < 4; position += 1) {
        const value = norm(indices[position], position);
        values[position] = value;
        const channel = cfa[position];
        rgb[channel] += value;
        counts[channel] += 1;
      }
      for (let channel = 0; channel < 3; channel += 1) {
        if (counts[channel]) rgb[channel] /= counts[channel];
      }
      const transformed: [number, number, number] = [
        matrix[0] * rgb[0] + matrix[1] * rgb[1] + matrix[2] * rgb[2],
        matrix[3] * rgb[0] + matrix[4] * rgb[1] + matrix[5] * rgb[2],
        matrix[6] * rgb[0] + matrix[7] * rgb[1] + matrix[8] * rgb[2],
      ];
      for (let position = 0; position < 4; position += 1) {
        const channel = cfa[position];
        // Greens keep their offset from the cell mean, so luminance detail is
        // not flattened to one value per 2x2 cell. Additive, not a ratio: near
        // black the mean approaches zero (and noise can push it negative), where
        // a ratio either collapses both greens onto one value or explodes.
        const detail = counts[channel] > 1 ? values[position] - rgb[channel] : 0;
        store(indices[position], transformed[channel] + detail, position);
      }
    }
  }
}

function transferPerPixel(
  width: number,
  height: number,
  cfa: [number, number, number, number],
  norm: (index: number, cell: number) => number,
  matrix: Matrix3,
  lowpass: Float32Array,
  store: (index: number, value: number, cell: number) => void,
): void {
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const cell = (y & 1) * 2 + (x & 1);
      const channel = cfa[cell];
      const rgb: [number, number, number] = [
        lowpass[index * 3],
        lowpass[index * 3 + 1],
        lowpass[index * 3 + 2],
      ];
      // The sampled channel uses its exact value; only the other two are guessed.
      rgb[channel] = norm(index, cell);
      const row = channel * 3;
      store(index, matrix[row] * rgb[0] + matrix[row + 1] * rgb[1] + matrix[row + 2] * rgb[2], cell);
    }
  }
}

function transferLowFrequency(
  width: number,
  height: number,
  cfa: [number, number, number, number],
  norm: (index: number, cell: number) => number,
  matrix: Matrix3,
  lowpass: Float32Array,
  store: (index: number, value: number, cell: number) => void,
): void {
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const cell = (y & 1) * 2 + (x & 1);
      const channel = cfa[cell];
      const r = lowpass[index * 3];
      const g = lowpass[index * 3 + 1];
      const b = lowpass[index * 3 + 2];
      const row = channel * 3;
      // (M - I) applied to the low-frequency triple; the original value carries
      // all the high frequency through untouched, identically in every channel.
      const corrected = matrix[row] * r + matrix[row + 1] * g + matrix[row + 2] * b
        - (channel === 0 ? r : channel === 1 ? g : b);
      store(index, norm(index, cell) + corrected, cell);
    }
  }
}

// ------------------------------------------------------------------ lowpass

// One RGB triple per 2x2 cell, bilinearly resampled back to full resolution.
// Cheap, and identical in cutoff for all three channels — which is what makes
// the correction term in `lowfreq` free of channel-dependent high frequency.
function buildLowpass(
  width: number,
  height: number,
  cfa: [number, number, number, number],
  norm: (index: number, cell: number) => number,
  radius: number,
): Float32Array {
  const cellsWide = width >> 1;
  const cellsHigh = height >> 1;
  const cells = new Float32Array(cellsWide * cellsHigh * 3);

  for (let cellY = 0; cellY < cellsHigh; cellY += 1) {
    for (let cellX = 0; cellX < cellsWide; cellX += 1) {
      const base = cellY * 2 * width + cellX * 2;
      const indices = [base, base + 1, base + width, base + width + 1];
      const sums = [0, 0, 0];
      const counts = [0, 0, 0];
      for (let position = 0; position < 4; position += 1) {
        const channel = cfa[position];
        sums[channel] += norm(indices[position], position);
        counts[channel] += 1;
      }
      const target = (cellY * cellsWide + cellX) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        cells[target + channel] = counts[channel] ? sums[channel] / counts[channel] : 0;
      }
    }
  }

  if (radius > 0) blurCells(cells, cellsWide, cellsHigh, radius);

  const full = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    // Cell centres sit at pixel (2c + 0.5); solve for the fractional position.
    const cy = (y - 0.5) / 2;
    const y0 = Math.max(0, Math.min(cellsHigh - 1, Math.floor(cy)));
    const y1 = Math.max(0, Math.min(cellsHigh - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, cy - y0));
    for (let x = 0; x < width; x += 1) {
      const cx = (x - 0.5) / 2;
      const x0 = Math.max(0, Math.min(cellsWide - 1, Math.floor(cx)));
      const x1 = Math.max(0, Math.min(cellsWide - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, cx - x0));
      const a = (y0 * cellsWide + x0) * 3;
      const b = (y0 * cellsWide + x1) * 3;
      const c = (y1 * cellsWide + x0) * 3;
      const d = (y1 * cellsWide + x1) * 3;
      const target = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        const top = cells[a + channel] * (1 - fx) + cells[b + channel] * fx;
        const bottom = cells[c + channel] * (1 - fx) + cells[d + channel] * fx;
        full[target + channel] = top * (1 - fy) + bottom * fy;
      }
    }
  }
  return full;
}

// Separable box blur over the cell grid, run twice so the response is closer to
// a gaussian than a box.
function blurCells(cells: Float32Array, wide: number, high: number, radius: number): void {
  const temp = new Float32Array(cells.length);
  for (let pass = 0; pass < 2; pass += 1) {
    for (let y = 0; y < high; y += 1) {
      for (let x = 0; x < wide; x += 1) {
        for (let c = 0; c < 3; c += 1) {
          let sum = 0;
          let count = 0;
          for (let d = -radius; d <= radius; d += 1) {
            const sx = Math.min(wide - 1, Math.max(0, x + d));
            sum += cells[(y * wide + sx) * 3 + c];
            count += 1;
          }
          temp[(y * wide + x) * 3 + c] = sum / count;
        }
      }
    }
    for (let y = 0; y < high; y += 1) {
      for (let x = 0; x < wide; x += 1) {
        for (let c = 0; c < 3; c += 1) {
          let sum = 0;
          let count = 0;
          for (let d = -radius; d <= radius; d += 1) {
            const sy = Math.min(high - 1, Math.max(0, y + d));
            sum += temp[(sy * wide + x) * 3 + c];
            count += 1;
          }
          cells[(y * wide + x) * 3 + c] = sum / count;
        }
      }
    }
  }
}
