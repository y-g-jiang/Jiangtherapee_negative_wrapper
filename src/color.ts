// Cross-camera colour transfer.
//
// A DNG ColorMatrix maps XYZ(D50-adapted) to that camera's native RAW space.
// Two cameras with different spectral responses therefore describe the same
// scene with different RAW triples, so pixels moved from one body into another
// body's shell must be re-expressed in the target's space:
//
//     M = CM_dst · inv(CM_src)
//
// Both matrices have to be evaluated at the *same* illuminant, which is the one
// the source frame was shot under — recovered from its AsShotNeutral, exactly
// as a DNG converter does when it interpolates between CalibrationIlluminant1
// and 2.

export type Matrix3 = [number, number, number, number, number, number, number, number, number];
export type Vector3 = [number, number, number];

export interface CameraColor {
  colorMatrix1: Matrix3 | null;
  colorMatrix2: Matrix3 | null;
  illuminant1: number;
  illuminant2: number;
  asShotNeutral: Vector3 | null;
}

export function multiply(a: Matrix3, b: Matrix3): Matrix3 {
  const out = new Array(9).fill(0) as number[];
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      let sum = 0;
      for (let k = 0; k < 3; k += 1) sum += a[row * 3 + k] * b[k * 3 + col];
      out[row * 3 + col] = sum;
    }
  }
  return out as Matrix3;
}

export function apply(m: Matrix3, v: Vector3): Vector3 {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

export function invert(m: Matrix3): Matrix3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return null;
  const inv = 1 / determinant;
  return [
    (e * i - f * h) * inv, (c * h - b * i) * inv, (b * f - c * e) * inv,
    (f * g - d * i) * inv, (a * i - c * g) * inv, (c * d - a * f) * inv,
    (d * h - e * g) * inv, (b * g - a * h) * inv, (a * e - b * d) * inv,
  ];
}

// EXIF LightSource codes used by CalibrationIlluminant1/2, in kelvin.
const ILLUMINANT_KELVIN: Record<number, number> = {
  1: 5503,  // Daylight
  2: 4230,  // Fluorescent
  3: 2856,  // Tungsten
  4: 5500,  // Flash
  9: 5503,  // Fine weather
  10: 6504, // Cloudy
  11: 7504, // Shade
  17: 2856, // Standard light A
  18: 4874, // Standard light B
  19: 6774, // Standard light C
  20: 5503, // D55
  21: 6504, // D65
  22: 7504, // D75
  23: 5003, // D50
};

export function illuminantKelvin(code: number): number | null {
  return ILLUMINANT_KELVIN[code] ?? null;
}

// McCamy's approximation; accurate to a few kelvin over the range that matters
// here and needs no Planckian locus table.
export function correlatedColorTemperature(xyz: Vector3): number {
  const sum = xyz[0] + xyz[1] + xyz[2];
  if (sum <= 0) return 6504;
  const x = xyz[0] / sum;
  const y = xyz[1] / sum;
  const n = (x - 0.332) / (0.1858 - y);
  const cct = 449 * n ** 3 + 3525 * n ** 2 + 6823.3 * n + 5520.33;
  return Number.isFinite(cct) ? Math.min(25000, Math.max(1667, cct)) : 6504;
}

// White point of a CIE D-series illuminant, falling back to the Planckian locus
// below 4000 K where the D series is not defined.
export function illuminantXYZ(kelvin: number): Vector3 {
  const t = Math.min(25000, Math.max(1667, kelvin));
  let x: number;
  if (t >= 4000) {
    x = t <= 7000
      ? 0.244063 + 0.09911e3 / t + 2.9678e6 / t ** 2 - 4.607e9 / t ** 3
      : 0.237040 + 0.24748e3 / t + 1.9018e6 / t ** 2 - 2.0064e9 / t ** 3;
  } else {
    x = -0.2661239e9 / t ** 3 - 0.2343589e6 / t ** 2 + 0.8776956e3 / t + 0.179910;
  }
  const y = t >= 4000
    ? -3.000 * x * x + 2.870 * x - 0.275
    : -0.9549476 * x ** 3 - 1.37418593 * x * x + 2.09137015 * x - 0.16748867;
  if (!(y > 0)) return [0.9504, 1, 1.0888];
  return [x / y, 1, (1 - x - y) / y];
}

const BRADFORD: Matrix3 = [
  0.8951, 0.2664, -0.1614,
  -0.7502, 1.7135, 0.0367,
  0.0389, -0.0685, 1.0296,
];

// Bradford chromatic adaptation from one white point to another.
export function adaptation(from: Vector3, to: Vector3): Matrix3 | null {
  const inverse = invert(BRADFORD);
  if (!inverse) return null;
  const source = apply(BRADFORD, from);
  const target = apply(BRADFORD, to);
  if (!source.every((value) => Math.abs(value) > 1e-9)) return null;
  const scale: Matrix3 = [
    target[0] / source[0], 0, 0,
    0, target[1] / source[1], 0,
    0, 0, target[2] / source[2],
  ];
  return multiply(inverse, multiply(scale, BRADFORD));
}

// A vendor RAW has a single matrix, calibrated at D65 in LibRaw's table, so
// there is nothing to interpolate between. Adapting it towards the shot's own
// illuminant recovers part of what a second calibration would have given.
// Deliberately conservative: the temperature is clamped to a range where the
// locus is trustworthy, and a shot already close to the calibration is left
// alone rather than nudged by noise in the recovered temperature.
const ADAPT_MIN_KELVIN = 3000;
const ADAPT_MAX_KELVIN = 12000;
const ADAPT_DEAD_ZONE = 400;

export function adaptSingleMatrix(matrix: Matrix3, calibrationKelvin: number, shotKelvinValue: number): Matrix3 {
  const target = Math.min(ADAPT_MAX_KELVIN, Math.max(ADAPT_MIN_KELVIN, shotKelvinValue));
  if (Math.abs(target - calibrationKelvin) < ADAPT_DEAD_ZONE) return matrix;
  const cat = adaptation(illuminantXYZ(target), illuminantXYZ(calibrationKelvin));
  return cat ? multiply(matrix, cat) : matrix;
}

// DNG interpolates between the two calibrations linearly in 1/T.
export function interpolateMatrix(color: CameraColor, kelvin: number): Matrix3 | null {
  return matrixAt(color, kelvin, true);
}

function matrixAt(color: CameraColor, kelvin: number, adapt: boolean): Matrix3 | null {
  const { colorMatrix1, colorMatrix2 } = color;
  if (!colorMatrix1 && !colorMatrix2) return null;
  const k1 = illuminantKelvin(color.illuminant1);
  const k2 = illuminantKelvin(color.illuminant2);

  // Only one calibration available (every vendor RAW, via LibRaw's table):
  // adapt it towards the shot instead of pretending it applies everywhere.
  if (!colorMatrix1 || !colorMatrix2 || (k1 && k2 && k1 === k2)) {
    const single = colorMatrix2 ?? colorMatrix1!;
    const calibration = (colorMatrix2 ? k2 : k1) ?? 6504;
    return adapt ? adaptSingleMatrix(single, calibration, kelvin) : single;
  }
  if (!k1 || !k2) return colorMatrix2;

  const [low, high, matrixLow, matrixHigh] = k1 < k2
    ? [k1, k2, colorMatrix1, colorMatrix2]
    : [k2, k1, colorMatrix2, colorMatrix1];
  if (kelvin <= low) return matrixLow;
  if (kelvin >= high) return matrixHigh;

  const weight = (1 / kelvin - 1 / high) / (1 / low - 1 / high);
  return matrixLow.map((value, index) => value * weight + matrixHigh[index] * (1 - weight)) as Matrix3;
}

// The illuminant the source frame was shot under, in its own camera space.
// Iterates because the matrix used to reach XYZ itself depends on the answer.
export function shotKelvin(color: CameraColor): number {
  const neutral = color.asShotNeutral;
  if (!neutral) return 6504;
  let kelvin = 6504;
  // Fixed point: the matrix used to reach XYZ depends on the temperature it is
  // being solved for, so this is iterated rather than solved once.
  for (let round = 0; round < 6; round += 1) {
    const matrix = matrixAt(color, kelvin, false);
    if (!matrix) break;
    const inverse = invert(matrix);
    if (!inverse) break;
    const solved = correlatedColorTemperature(apply(inverse, neutral));
    // Damped so a single-matrix camera cannot oscillate between two estimates.
    const next = kelvin + (solved - kelvin) * 0.7;
    if (Math.abs(next - kelvin) < 1) {
      kelvin = next;
      break;
    }
    kelvin = next;
  }
  return kelvin;
}

export interface Transfer {
  matrix: Matrix3;
  /** AsShotNeutral re-expressed in the target camera's space. */
  neutral: Vector3 | null;
  kelvin: number;
  sourceMatrix: Matrix3;
  targetMatrix: Matrix3;
}

// Per-channel gain instead of the full 3x3.
//
// A diagonal matrix touches no other channel, so it can be applied straight to
// mosaiced data: every site only ever needs the value it already holds. Nothing
// is interpolated, the channels keep identical high frequency, and demosaic
// sees exactly the structure it expects — the false colour that any cross-
// channel form introduces simply cannot arise.
//
// The gain is fixed by the neutral point rather than by the diagonal of M: what
// matters most is that neutral stays neutral in the target's space. Cross-
// channel colour correction is what is given up, and the shell keeps its own
// ColorMatrix, ForwardMatrix and profile tables to do the rest.
export function diagonalGain(matrix: Matrix3, sourceNeutral: Vector3): Vector3 | null {
  const target = apply(matrix, sourceNeutral);
  if (!target.every((value) => value > 0) || !sourceNeutral.every((value) => value > 0)) return null;
  const raw: Vector3 = [
    target[0] / sourceNeutral[0],
    target[1] / sourceNeutral[1],
    target[2] / sourceNeutral[2],
  ];
  // Normalised on green so exposure is untouched and only the balance moves.
  if (!(raw[1] > 0)) return null;
  return [raw[0] / raw[1], 1, raw[2] / raw[1]];
}

/** Where the source's neutral lands after the gain, normalised on green. */
export function gainedNeutral(sourceNeutral: Vector3, gain: Vector3): Vector3 {
  const value: Vector3 = [sourceNeutral[0] * gain[0], sourceNeutral[1] * gain[1], sourceNeutral[2] * gain[2]];
  return value[1] > 0 ? [value[0] / value[1], 1, value[2] / value[1]] : value;
}

export function computeTransfer(source: CameraColor, target: CameraColor): Transfer | null {
  const kelvin = shotKelvin(source);
  const sourceMatrix = interpolateMatrix(source, kelvin);
  const targetMatrix = interpolateMatrix(target, kelvin);
  if (!sourceMatrix || !targetMatrix) return null;
  const inverse = invert(sourceMatrix);
  if (!inverse) return null;
  const matrix = multiply(targetMatrix, inverse);
  // Without moving the neutral point too, a converter would read the new pixels
  // through the shell photo's white balance and the whole frame would shift.
  const neutral = source.asShotNeutral ? apply(matrix, source.asShotNeutral) : null;
  return { matrix, neutral, kelvin, sourceMatrix, targetMatrix };
}
