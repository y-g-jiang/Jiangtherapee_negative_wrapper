interface DecodeRequest {
  id: number;
  buffer: ArrayBuffer;
}

interface CodecModule {
  LibRaw?: new () => CodecInstance;
  JoRaw?: new () => CodecInstance;
}

interface CodecInstance {
  open(buffer: Uint8Array, settings: Record<string, unknown>): void;
  metadata(fullOutput: boolean): Record<string, any>;
  getRawImage(): { data: Uint16Array; width: number; height: number };
  getBlackLevels?: () => Record<string, any>;
  delete?: () => void;
  close?: () => void;
}

interface CodecResponse {
  id: number;
  ok: boolean;
  data?: ArrayBuffer;
  width?: number;
  height?: number;
  make?: string;
  model?: string;
  blackLevels?: number[];
  whiteLevel?: number;
  error?: string;
}

interface WorkerScope {
  location: Location;
  onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(message: CodecResponse, options?: StructuredSerializeOptions): void;
}

const workerScope = globalThis as unknown as WorkerScope;

let modulePromise: Promise<CodecModule> | null = null;

function firstPositive(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (Array.isArray(value)) {
      const nested = firstPositive(...value);
      if (nested !== undefined) return nested;
      continue;
    }
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return undefined;
}

function fourNumbers(value: unknown): number[] | null {
  if (!value || typeof (value as ArrayLike<unknown>).length !== "number") return null;
  const numbers = Array.from(value as ArrayLike<unknown>, Number).slice(0, 4);
  return numbers.length === 4 && numbers.every(Number.isFinite) ? numbers : null;
}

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
  try {
    const module = await getModule();
    const RawClass = module.LibRaw || module.JoRaw;
    if (!RawClass) throw new Error("WASM 中没有 LibRaw/JoRaw 类");

    raw = new RawClass();
    raw.open(new Uint8Array(buffer), {});
    const metadata = raw.metadata(true) || {};
    const rawImage = raw.getRawImage();
    if (!rawImage?.data || !rawImage.width || !rawImage.height) {
      throw new Error("LibRaw 没有返回 CFA 数组");
    }

    const expectedSamples = rawImage.width * rawImage.height;
    if (rawImage.data.length !== expectedSamples) {
      throw new Error(`LibRaw 返回 ${rawImage.data.length} 个样本，预期 ${expectedSamples}`);
    }

    let blackInfo: Record<string, any> = {};
    try {
      blackInfo = raw.getBlackLevels?.() || {};
    } catch {
      // Some LibRaw builds expose metadata but not the optional black-level helper.
    }
    const colorData = metadata.color_data || {};
    const dngLevels = colorData.dng_levels || {};
    const blackLevels = fourNumbers(blackInfo.dng_cblack)
      || fourNumbers(blackInfo.cblack)
      || fourNumbers(colorData.cblack_rawpy_style)
      || fourNumbers(dngLevels.dng_cblack)
      || [Number(colorData.black) || 0, Number(colorData.black) || 0, Number(colorData.black) || 0, Number(colorData.black) || 0];
    const whiteLevel = firstPositive(
      dngLevels.dng_whitelevel,
      colorData.maximum,
      blackInfo.maximum,
      colorData.fmaximum,
      colorData.data_maximum,
    ) || 16383;

    const data = rawImage.data.byteOffset === 0
      && rawImage.data.byteLength === rawImage.data.buffer.byteLength
      ? rawImage.data
      : rawImage.data.slice();
    const dataBuffer = data.buffer as ArrayBuffer;
    const response: CodecResponse = {
      id,
      ok: true,
      data: dataBuffer,
      width: rawImage.width,
      height: rawImage.height,
      make: String(metadata.camera_make || "Unknown"),
      model: String(metadata.camera_model || "Unknown"),
      blackLevels,
      whiteLevel,
    };
    workerScope.postMessage(response, { transfer: [dataBuffer] });
  } catch (error) {
    const response: CodecResponse = {
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    workerScope.postMessage(response);
  } finally {
    if (typeof raw?.delete === "function") raw.delete();
    else if (typeof raw?.close === "function") raw.close();
  }
};

export {};
