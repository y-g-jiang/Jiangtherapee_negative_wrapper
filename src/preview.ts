// Builds an RGB thumbnail straight from the CFA array.
//
// A wrapped DNG must not carry the shell camera's preview: every thumbnail
// viewer would then show the shell's original photo instead of the pixels
// actually in the file. So the old previews are dropped at extraction time and
// a new one is generated here from the pixels being written.
//
// Demosaic is 2x2 binning — one output pixel per CFA cell. It cannot produce
// colour fringing or false detail, needs no interpolation, and a thumbnail is
// downscaled far below the point where anything better would show.

export interface ThumbnailInput {
  data: Uint16Array;
  width: number;
  height: number;
  /** DNG CFAPattern as hex, e.g. "00010102" for RGGB. */
  cfaPatternHex: string | null;
  /** Black level per 2x2 position, row-major. */
  blackLevel2x2: [number, number, number, number] | null;
  whiteLevel: number | null;
  /** Camera-neutral白平衡 (AsShotNeutral), as R/G/B multipliers' denominators. */
  asShotNeutral?: [number, number, number] | null;
}

export interface Thumbnail {
  rgb: Uint8Array;
  width: number;
  height: number;
}

const SRGB_LUT = (() => {
  // 12-bit input resolution is far more than a thumbnail needs and keeps the
  // table small enough to build on every call site without care.
  const table = new Uint8Array(4096);
  for (let index = 0; index < table.length; index += 1) {
    const linear = index / (table.length - 1);
    const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
    table[index] = Math.max(0, Math.min(255, Math.round(encoded * 255)));
  }
  return table;
})();

// CFAPattern values: 0=Red, 1=Green, 2=Blue. Anything else (CMY sensors) has no
// place in a Bayer shell and is rejected upstream.
function cellChannels(cfaPatternHex: string | null): [number, number, number, number] {
  if (!cfaPatternHex || cfaPatternHex.length !== 8) return [0, 1, 1, 2];
  const values: number[] = [];
  for (let index = 0; index < 4; index += 1) {
    values.push(Number.parseInt(cfaPatternHex.slice(index * 2, index * 2 + 2), 16));
  }
  return [values[0], values[1], values[2], values[3]];
}

// Known before the pixels are touched, so the output file can be sized and laid
// out before the thumbnail itself is rendered.
export function thumbnailSize(width: number, height: number, longEdge = 256): { width: number; height: number; step: number } {
  const cellsWide = width >> 1;
  const cellsHigh = height >> 1;
  if (cellsWide < 1 || cellsHigh < 1) throw new Error("图像太小，无法生成缩略图");
  // Integer box filter: each output pixel averages step x step CFA cells.
  const step = Math.max(1, Math.floor(Math.max(cellsWide, cellsHigh) / longEdge));
  return {
    width: Math.max(1, Math.floor(cellsWide / step)),
    height: Math.max(1, Math.floor(cellsHigh / step)),
    step,
  };
}

export function generateThumbnail(input: ThumbnailInput, longEdge = 256): Thumbnail {
  const { data, width, height } = input;
  const channels = cellChannels(input.cfaPatternHex);
  const black = input.blackLevel2x2 ?? [0, 0, 0, 0];
  const white = input.whiteLevel ?? 65535;

  const { width: outWidth, height: outHeight, step } = thumbnailSize(width, height, longEdge);

  const scale = new Float64Array(3);
  const neutral = input.asShotNeutral;
  for (let channel = 0; channel < 3; channel += 1) {
    // AsShotNeutral is the camera-space value of a neutral subject, so the
    // white balance gain is its reciprocal, normalised to green.
    const value = neutral && neutral[channel] > 0 ? neutral[1] / neutral[channel] : 1;
    scale[channel] = value;
  }

  const rgb = new Uint8Array(outWidth * outHeight * 3);
  const sums = new Float64Array(3);
  const counts = new Int32Array(3);

  for (let outY = 0; outY < outHeight; outY += 1) {
    for (let outX = 0; outX < outWidth; outX += 1) {
      sums.fill(0);
      counts.fill(0);
      for (let cellY = outY * step; cellY < (outY + 1) * step; cellY += 1) {
        const rowBase = cellY * 2 * width;
        for (let cellX = outX * step; cellX < (outX + 1) * step; cellX += 1) {
          const columnBase = cellX * 2;
          for (let position = 0; position < 4; position += 1) {
            const offset = rowBase + (position >> 1) * width + columnBase + (position & 1);
            const span = white - black[position];
            if (span <= 0) continue;
            const normalised = (data[offset] - black[position]) / span;
            const channel = channels[position];
            if (channel > 2) continue;
            sums[channel] += normalised;
            counts[channel] += 1;
          }
        }
      }
      const target = (outY * outWidth + outX) * 3;
      for (let channel = 0; channel < 3; channel += 1) {
        const mean = counts[channel] ? sums[channel] / counts[channel] : 0;
        const balanced = mean * scale[channel];
        const clamped = balanced < 0 ? 0 : balanced > 1 ? 1 : balanced;
        rgb[target + channel] = SRGB_LUT[Math.round(clamped * (SRGB_LUT.length - 1))];
      }
    }
  }

  return { rgb, width: outWidth, height: outHeight };
}
