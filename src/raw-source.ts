import type { CameraColor, Matrix3, Vector3 } from "./color.ts";
import {
  decodeBlackLevel,
  decodeUncompressedDngSource,
  decodeWhiteLevel,
  inspectDng,
  type DecodedPixelSource,
  type DngAnalysis,
} from "./dng.ts";

export interface PixelSourceInspection {
  fileName: string;
  fileSize: number;
  make: string;
  model: string;
  width: number;
  height: number;
  megapixels: number;
  bitsPerSample: number;
  rawPayloadBytes: number;
  sourceFormat: string;
  decoder: "direct" | "libraw-wasm";
  cfaPatternHex: string | null;
  // Available straight from a DNG container; for vendor RAW the decoder has to
  // run first, so the check-up reports these as pending rather than guessing.
  blackLevel2x2: [number, number, number, number] | null;
  whiteLevel: number | null;
  /** The container's own calibration, when the file has one. */
  cameraColor: CameraColor | null;
  forwardMatrix1: Matrix3 | null;
  forwardMatrix2: Matrix3 | null;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  data?: ArrayBuffer;
  width?: number;
  height?: number;
  make?: string;
  model?: string;
  cfaPatternHex?: string | null;
  blackLevel2x2?: number[] | null;
  whiteLevel?: number | null;
  librawVersion?: string;
  cameraColor?: {
    colorMatrix1: number[] | null;
    colorMatrix2: number[] | null;
    illuminant1: number;
    illuminant2: number;
    asShotNeutral: number[] | null;
  } | null;
  notes?: string[];
  error?: string;
}

let requestId = 0;

function extension(fileName: string): string {
  return fileName.split(".").at(-1)?.toUpperCase() || "RAW";
}

function fromContainer(file: File, analysis: DngAnalysis): PixelSourceInspection {
  const direct = analysis.compression === 1
    && analysis.bitsPerSample === 16
    && analysis.storage === "strips";
  return {
    fileName: file.name,
    fileSize: file.size,
    make: analysis.make,
    model: analysis.model,
    width: analysis.width,
    height: analysis.height,
    megapixels: analysis.megapixels,
    bitsPerSample: analysis.bitsPerSample,
    rawPayloadBytes: direct ? analysis.rawPayloadBytes : analysis.width * analysis.height * 2,
    sourceFormat: `${extension(file.name)} / ${analysis.compressionName}`,
    decoder: direct ? "direct" : "libraw-wasm",
    cfaPatternHex: analysis.cfaPatternHex,
    blackLevel2x2: decodeBlackLevel(analysis.blackLevel, analysis.blackLevelRepeatDim, analysis.blackLevelType),
    whiteLevel: decodeWhiteLevel(analysis.whiteLevel),
    cameraColor: hasMatrix(analysis.cameraColor) ? analysis.cameraColor : null,
    forwardMatrix1: analysis.forwardMatrix1,
    forwardMatrix2: analysis.forwardMatrix2,
  };
}

function hasMatrix(color: CameraColor | null | undefined): boolean {
  return !!color && !!(color.colorMatrix1 || color.colorMatrix2);
}

export async function inspectPixelSource(file: File): Promise<PixelSourceInspection> {
  const buffer = await file.arrayBuffer();
  try {
    return fromContainer(file, inspectDng(buffer, file.name));
  } catch (error) {
    if (/\.dng$/i.test(file.name)) throw error;
    return {
      fileName: file.name,
      fileSize: file.size,
      make: "RAW",
      model: file.name,
      width: 0,
      height: 0,
      megapixels: 0,
      bitsPerSample: 16,
      rawPayloadBytes: 0,
      sourceFormat: `${extension(file.name)} / COMPRESSED`,
      decoder: "libraw-wasm",
      cfaPatternHex: null,
      blackLevel2x2: null,
      whiteLevel: null,
      cameraColor: null,
      forwardMatrix1: null,
      forwardMatrix2: null,
    };
  }
}

function decodeWithWorker(file: File, onStatus?: (message: string) => void): Promise<WorkerResponse> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./raw-codec.worker.ts", import.meta.url), { type: "module" });
    const id = ++requestId;
    const finish = () => worker.terminate();
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      if (event.data.id !== id) return;
      finish();
      if (event.data.ok) resolve(event.data);
      else reject(new Error(event.data.error || "RAW 解码失败"));
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || "RAW 解码 worker 失败"));
    };
    onStatus?.("正在载入 LibRaw WASM");
    void file.arrayBuffer().then((buffer) => {
      onStatus?.("正在解压 CFA 数组");
      worker.postMessage({ id, buffer }, [buffer]);
    }, (error) => {
      finish();
      reject(error);
    });
  });
}

export async function decodePixelSource(
  file: File,
  inspection: PixelSourceInspection,
  onStatus?: (message: string) => void,
): Promise<DecodedPixelSource> {
  if (inspection.decoder === "direct") {
    onStatus?.("正在读取未压缩 CFA 数组");
    return decodeUncompressedDngSource(file);
  }

  const result = await decodeWithWorker(file, onStatus);
  if (!result.data || !result.width || !result.height) throw new Error("WASM 解码结果不完整");
  const data = new Uint16Array(result.data);
  if (data.length !== result.width * result.height) throw new Error("WASM 解码尺寸校验失败");
  return {
    fileName: file.name,
    fileSize: file.size,
    make: result.make || inspection.make,
    model: result.model || inspection.model,
    width: result.width,
    height: result.height,
    megapixels: result.width * result.height / 1_000_000,
    bitsPerSample: 16,
    rawPayloadBytes: data.byteLength,
    sourceFormat: inspection.sourceFormat,
    decoder: "libraw-wasm",
    // LibRaw's CFA pattern is indexed from the visible origin the worker just
    // cropped to, so it beats a container tag read before cropping.
    cfaPatternHex: result.cfaPatternHex ?? inspection.cfaPatternHex,
    blackLevel2x2: normaliseLevels(result.blackLevel2x2),
    whiteLevel: result.whiteLevel ?? null,
    // A DNG states its own calibration, usually with two illuminants; LibRaw's
    // table has a single D65 matrix keyed on the model name. Prefer what the
    // file says about itself and fall back to the lookup only when it says
    // nothing — which is every vendor RAW.
    cameraColor: inspection.cameraColor ?? normaliseCameraColor(result.cameraColor),
    // Only a DNG container states a ForwardMatrix; LibRaw's table has none, in
    // which case the shell's is dropped rather than misapplied.
    forwardMatrix1: inspection.forwardMatrix1,
    forwardMatrix2: inspection.forwardMatrix2,
    notes: result.notes,
    data,
  };
}

function normaliseCameraColor(value: WorkerResponse["cameraColor"]): CameraColor | null {
  if (!value) return null;
  const matrix = (input: number[] | null) => (input && input.length === 9 ? (input as unknown as Matrix3) : null);
  const neutral = value.asShotNeutral && value.asShotNeutral.length === 3 && value.asShotNeutral.every((v) => v > 0)
    ? (value.asShotNeutral as unknown as Vector3)
    : null;
  const colorMatrix1 = matrix(value.colorMatrix1);
  const colorMatrix2 = matrix(value.colorMatrix2);
  if (!colorMatrix1 && !colorMatrix2 && !neutral) return null;
  return { colorMatrix1, colorMatrix2, illuminant1: value.illuminant1, illuminant2: value.illuminant2, asShotNeutral: neutral };
}

function normaliseLevels(values: number[] | null | undefined): [number, number, number, number] | null {
  if (!values || values.length !== 4 || !values.every((value) => Number.isFinite(value))) return null;
  return [values[0], values[1], values[2], values[3]];
}
