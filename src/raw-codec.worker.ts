import { cropInPlace, planCrop, type CodecSizes } from "./raw-crop.ts";

interface DecodeRequest {
  id: number;
  buffer: ArrayBuffer;
}

interface CodecMetadata {
  camera_make: string;
  camera_model: string;
  /** XYZ(D65) -> camera, LibRaw's lookup of the Adobe coefficient table. */
  cam_xyz: number[][];
  /** Camera white balance multipliers; the reciprocal is AsShotNeutral. */
  cam_mul: number[];
  sizes: CodecSizes;
  idata: { filters: number; cdesc: string; colors: number };
  cfa: { bayer: boolean; reason?: string; dng_pattern_hex?: string };
  levels: { effective_black_2x2: number[]; effective_white: number; maximum: number };
}

interface CodecInstance {
  open(buffer: Uint8Array, settings: Record<string, unknown>): void;
  metadata(): CodecMetadata;
  getRawImage(): { data: Uint16Array; width: number; height: number };
  delete?: () => void;
}

interface CodecModule {
  LibRaw: new () => CodecInstance;
  librawVersion(): string;
}

export interface CodecResponse {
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

// A vendor RAW carries no DNG colour tags, but LibRaw has already matched the
// camera model against its coefficient table, so the calibration is available
// all the same: cam_xyz is the D65 matrix and cam_mul's reciprocal is the shot
// neutral. Only one illuminant is known, so both slots are given D65.
function cameraColorFrom(meta: CodecMetadata) {
  const rows = meta.cam_xyz;
  const usable = Array.isArray(rows) && rows.length >= 3
    && rows.slice(0, 3).some((row) => row.some((value) => value !== 0));
  const matrix = usable ? [...rows[0], ...rows[1], ...rows[2]] : null;

  const mul = meta.cam_mul;
  const neutral = Array.isArray(mul) && mul.length >= 3 && mul[0] > 0 && mul[1] > 0 && mul[2] > 0
    ? [mul[1] / mul[0], 1, mul[1] / mul[2]]
    : null;

  if (!matrix && !neutral) return null;
  return { colorMatrix1: null, colorMatrix2: matrix, illuminant1: 21, illuminant2: 21, asShotNeutral: neutral };
}

interface WorkerScope {
  location: Location;
  onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(message: CodecResponse, options?: StructuredSerializeOptions): void;
}

const workerScope = globalThis as unknown as WorkerScope;

let modulePromise: Promise<CodecModule> | null = null;

async function getModule(): Promise<CodecModule> {
  if (!modulePromise) {
    const moduleUrl = new URL("../codecs/joraw.js", workerScope.location.href).href;
    const wasmUrl = new URL("../codecs/joraw.wasm", workerScope.location.href).href;
    modulePromise = import(/* @vite-ignore */ moduleUrl).then(async (imported: any) => {
      if (typeof imported.default !== "function") throw new Error("joraw.js 缺少初始化函数");
      return imported.default({
        locateFile: (path: string, scriptDirectory: string) => path.endsWith("joraw.wasm")
          ? wasmUrl
          : scriptDirectory + path,
      }) as Promise<CodecModule>;
    });
  }
  return modulePromise;
}

workerScope.onmessage = async (event: MessageEvent<DecodeRequest>) => {
  const { id, buffer } = event.data;
  let raw: CodecInstance | null = null;
  const notes: string[] = [];
  try {
    const module = await getModule();
    raw = new module.LibRaw();
    raw.open(new Uint8Array(buffer), {});

    const image = raw.getRawImage();
    const meta = raw.metadata();
    const sizes = meta.sizes;

    if (image.data.length !== image.width * image.height) {
      throw new Error(`LibRaw 返回 ${image.data.length} 个样本，预期 ${image.width * image.height}`);
    }
    if (!meta.cfa.bayer) {
      throw new Error(`源不是 3 色 Bayer 马赛克（${meta.cfa.reason || "未知"}），无法套入 Bayer 壳`);
    }

    const black = meta.levels.effective_black_2x2;
    const plan = planCrop(image.data, sizes, black);
    notes.push(...plan.notes);
    const { width, height } = plan;

    // Cropping starts at the visible origin, which is where LibRaw's COLOR()
    // and therefore the reported CFA pattern are indexed from.
    const cropped = cropInPlace(image.data, image.width, plan.left, plan.top, width, height);
    const output = cropped.slice();
    const dataBuffer = output.buffer as ArrayBuffer;

    workerScope.postMessage({
      id,
      ok: true,
      data: dataBuffer,
      width,
      height,
      make: meta.camera_make || "Unknown",
      model: meta.camera_model || "Unknown",
      cfaPatternHex: meta.cfa.dng_pattern_hex ?? null,
      blackLevel2x2: black,
      whiteLevel: meta.levels.effective_white || meta.levels.maximum || null,
      librawVersion: module.librawVersion(),
      cameraColor: cameraColorFrom(meta),
      notes,
    }, { transfer: [dataBuffer] });
  } catch (error) {
    workerScope.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    raw?.delete?.();
  }
};

export {};
