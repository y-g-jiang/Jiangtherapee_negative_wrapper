import { AlertTriangle, Check, Download, LoaderCircle, Trash2, createIcons } from "lucide";
import {
  applyDecodedRawShell,
  extractDngShell,
  type AppliedDng,
  type ExtractedShell,
  type ShellCatalog,
  type ShellRecord,
} from "./dng.ts";
import { buildCheckup, cfaValues, formatCfa, shellLevels, type CheckRow } from "./checkup.ts";
import { getShell, listShells, removeShell, saveShell, type StoredShell } from "./library.ts";
import { decodePixelSource, inspectPixelSource, type PixelSourceInspection } from "./raw-source.ts";
import "./style.css";

const iconSet = { AlertTriangle, Check, Download, LoaderCircle, Trash2 };

interface Selection {
  record: ShellRecord;
  location: "public" | "local";
}

type ShellLoadState = "deferred" | "loading" | "ready" | "error";

const app = document.querySelector<HTMLDivElement>("#app")!;
app.innerHTML = `
  <div class="lab">
    <header class="masthead">
      <div class="mark">
        <span class="cfa" aria-hidden="true"><i class="c0"></i><i class="c1"></i><i class="c1"></i><i class="c2"></i></span>
        <div>
          <h1>DNG Shell Lab</h1>
          <p>把一组像素装进另一台相机的机身</p>
        </div>
      </div>
      <dl class="runtime">
        <div><dt>解码</dt><dd id="runtime-codec">LibRaw WASM</dd></div>
        <div><dt>文件</dt><dd>不离开本机</dd></div>
      </dl>
    </header>

    <section class="stage">
      <div class="stage-head">
        <h2><span class="stage-index">壳</span>目标相机</h2>
        <button class="more-toggle" id="toggle-more" hidden>更多壳</button>
      </div>
      <div class="camera-grid" id="cameras"></div>
      <div class="camera-grid" id="cameras-more" hidden style="margin-top:12px"></div>
    </section>

    <section class="stage">
      <div class="stage-head">
        <h2><span class="stage-index">瓤</span>像素源</h2>
        <span class="stage-note" id="source-state">待载入</span>
      </div>
      <label class="dropzone" id="source-drop" for="source-file">
        <input id="source-file" type="file" accept=".dng,.arw,.rw2,.nef,.raf,.cr2,.cr3,image/x-adobe-dng" />
        <strong>拖入或选择 RAW / DNG</strong>
        <span>未压缩 DNG 直读，压缩 RAW 交给 worker 里的 LibRaw</span>
      </label>
      <div id="source-readout"></div>
    </section>

    <section class="stage">
      <div class="stage-head">
        <h2><span class="stage-index">检</span>套壳体检</h2>
        <span class="stage-note">套壳会改变的四件事</span>
      </div>
      <div class="checkup" id="checkup">
        <div class="checkup-empty">选一台目标相机，再放入像素源。</div>
      </div>
      <div class="actions">
        <button class="button primary" id="apply-shell" disabled>生成 DNG</button>
        <button class="button" id="download-output" hidden><i data-lucide="download"></i><span>下载</span></button>
      </div>
      <div id="output-readout"></div>
    </section>

    <section class="stage">
      <details class="own-shell" id="own-shell">
        <summary>用自己的 DNG 做一个壳</summary>
        <div class="body">
          <label class="dropzone" id="extract-drop" for="extract-file">
            <input id="extract-file" type="file" accept=".dng,image/x-adobe-dng" />
            <strong>拖入一张 DNG</strong>
            <span>主 RAW 与全部预览都会被剥掉，只留元数据</span>
          </label>
          <div id="extract-readout"></div>
          <div class="actions" id="extract-actions" hidden>
            <button class="button" id="save-shell">存入本地壳库</button>
            <button class="button" id="download-shell"><i data-lucide="download"></i><span>下载壳包</span></button>
          </div>
        </div>
      </details>
    </section>

    <footer class="statusbar" id="statusbar">
      <div id="status"><span class="status-dot"></span><span>就绪</span></div>
      <div>照片只在这个页面里处理</div>
    </footer>
  </div>
`;

const cameraGrid = document.querySelector<HTMLDivElement>("#cameras")!;
const cameraGridMore = document.querySelector<HTMLDivElement>("#cameras-more")!;
const toggleMore = document.querySelector<HTMLButtonElement>("#toggle-more")!;
const sourceInput = document.querySelector<HTMLInputElement>("#source-file")!;
const sourceDrop = document.querySelector<HTMLLabelElement>("#source-drop")!;
const sourceReadout = document.querySelector<HTMLDivElement>("#source-readout")!;
const sourceState = document.querySelector<HTMLSpanElement>("#source-state")!;
const checkupPanel = document.querySelector<HTMLDivElement>("#checkup")!;
const applyButton = document.querySelector<HTMLButtonElement>("#apply-shell")!;
const downloadOutputButton = document.querySelector<HTMLButtonElement>("#download-output")!;
const outputReadout = document.querySelector<HTMLDivElement>("#output-readout")!;
const extractInput = document.querySelector<HTMLInputElement>("#extract-file")!;
const extractDrop = document.querySelector<HTMLLabelElement>("#extract-drop")!;
const extractReadout = document.querySelector<HTMLDivElement>("#extract-readout")!;
const extractActions = document.querySelector<HTMLDivElement>("#extract-actions")!;
const saveShellButton = document.querySelector<HTMLButtonElement>("#save-shell")!;
const downloadShellButton = document.querySelector<HTMLButtonElement>("#download-shell")!;
const statusbar = document.querySelector<HTMLElement>("#statusbar")!;

let catalog: ShellCatalog = { format: "", shellCount: 0, shells: [] };
let localShells: StoredShell[] = [];
let selection: Selection | null = null;
let extracted: ExtractedShell | null = null;
let sourceFile: File | null = null;
let sourceAnalysis: PixelSourceInspection | null = null;
let output: AppliedDng | null = null;
let showMore = false;
const publicShellCache = new Map<string, Blob>();
const publicShellStates = new Map<string, ShellLoadState>();

function refreshIcons(): void {
  createIcons({ icons: iconSet });
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB"];
  let size = value / 1024;
  let unit = units[0];
  for (let index = 1; size >= 1024 && index < units.length; index += 1) {
    size /= 1024;
    unit = units[index];
  }
  return `${size.toFixed(size >= 100 ? 0 : size >= 10 ? 1 : 2)} ${unit}`;
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function setStatus(message: string, busy = false): void {
  const status = document.querySelector<HTMLDivElement>("#status")!;
  statusbar.classList.toggle("busy", busy);
  status.innerHTML = `${busy ? '<i data-lucide="loader-circle"></i>' : '<span class="status-dot"></span>'}<span>${escapeHtml(message)}</span>`;
  refreshIcons();
}

function cfaSwatch(hex: string | null | undefined, small = false): string {
  const values = cfaValues(hex) ?? [];
  const cells = values.length === 4
    ? values.map((value) => `<i class="c${value <= 2 ? value : "x"}"></i>`).join("")
    : '<i class="cx"></i><i class="cx"></i><i class="cx"></i><i class="cx"></i>';
  return `<span class="cfa${small ? " small" : ""}" aria-hidden="true">${cells}</span>`;
}

function readout(entries: [string, string][]): string {
  return `<div class="readout">${entries
    .map(([key, value]) => `<div><span class="key">${escapeHtml(key)}</span><span class="value">${escapeHtml(value)}</span></div>`)
    .join("")}</div>`;
}

/* ----------------------------------------------------------------- cameras */

function cameraCard(record: ShellRecord, location: "public" | "local"): string {
  const selected = selection?.record.id === record.id && selection.location === location;
  const levels = shellLevels(record);
  const black = levels.black ? Math.max(...levels.black) : null;
  const range = levels.white && black !== null ? `${black}–${levels.white}` : "未记录";
  const megapixels = (record.width * record.height) / 1e6;
  return `
    <button class="camera-card" type="button" aria-pressed="${selected}"
            data-shell-id="${escapeHtml(record.id)}" data-location="${location}">
      <span class="camera-id">
        ${cfaSwatch(record.cfaPattern?.hex)}
        <span class="camera-name">
          <strong>${escapeHtml(record.model)}</strong>
          <span>${escapeHtml(record.make)}</span>
        </span>
      </span>
      <span class="camera-specs">
        <span>${record.width}×${record.height}</span><span>${megapixels.toFixed(1)} MP</span>
        <span>${formatCfa(record.cfaPattern?.hex)}</span><span>电平 ${range}</span>
      </span>
      <span class="camera-foot">
        <span>壳 ${formatBytes(record.packageBytes)}</span>
        ${location === "local"
          ? '<span class="card-delete" role="button" tabindex="0" title="删除本地壳"><i data-lucide="trash-2"></i></span>'
          : `<span>${(record.shellRatio * 100).toFixed(2)}% 原体积</span>`}
      </span>
    </button>`;
}

function renderCameras(): void {
  const featured = new Set(catalog.featured ?? []);
  const primary = catalog.shells.filter((record) => featured.size === 0 || featured.has(record.id));
  const rest = catalog.shells.filter((record) => featured.size > 0 && !featured.has(record.id));

  cameraGrid.innerHTML = primary.map((record) => cameraCard(record, "public")).join("");
  const localCards = localShells.map((item) => cameraCard(item.record, "local")).join("");
  cameraGridMore.innerHTML = rest.map((record) => cameraCard(record, "public")).join("") + localCards;
  const moreCount = rest.length + localShells.length;
  toggleMore.hidden = moreCount === 0;
  toggleMore.textContent = showMore ? "收起" : `更多壳 (${moreCount})`;
  cameraGridMore.hidden = !showMore || moreCount === 0;

  for (const card of document.querySelectorAll<HTMLButtonElement>(".camera-card")) {
    card.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest(".card-delete")) return;
      void selectShell(card.dataset.shellId!, card.dataset.location as "public" | "local");
    });
    card.querySelector(".card-delete")?.addEventListener("click", async (event) => {
      event.stopPropagation();
      const id = card.dataset.shellId!;
      await removeShell(id);
      if (selection?.record.id === id && selection.location === "local") selection = null;
      await loadLocalLibrary();
      renderCheckup();
      setStatus("本地壳已删除");
    });
  }
  refreshIcons();
}

async function selectShell(id: string, location: "public" | "local"): Promise<void> {
  const record = location === "public"
    ? catalog.shells.find((item) => item.id === id)
    : localShells.find((item) => item.id === id)?.record;
  if (!record) return;
  selection = { record, location };
  output = null;
  downloadOutputButton.hidden = true;
  outputReadout.innerHTML = "";
  renderCameras();
  renderCheckup();
  setStatus(`目标相机: ${record.model}`);
}

async function selectedShellBlob(): Promise<Blob> {
  if (!selection) throw new Error("尚未选择目标相机");
  if (selection.location === "local") {
    const item = await getShell(selection.record.id);
    if (!item) throw new Error("本地壳已不存在");
    return item.blob;
  }
  const selected = selection;
  const cached = publicShellCache.get(selected.record.id);
  if (cached) return cached;
  publicShellStates.set(selected.record.id, "loading");
  setStatus(`正在载入 ${selected.record.model} 壳`, true);
  try {
    const response = await fetch(`shells/${encodeURIComponent(selected.record.file)}`);
    if (!response.ok) throw new Error(`读取壳失败: HTTP ${response.status}`);
    const blob = await response.blob();
    if (blob.size !== selected.record.packageBytes) {
      throw new Error(`壳包长度 ${blob.size} 与目录记录的 ${selected.record.packageBytes} 不一致`);
    }
    publicShellCache.set(selected.record.id, blob);
    publicShellStates.set(selected.record.id, "ready");
    return blob;
  } catch (error) {
    publicShellStates.set(selected.record.id, "error");
    throw error;
  }
}

/* ---------------------------------------------------------------- check-up */

function checkRow(row: CheckRow): string {
  return `
    <div class="check-row">
      <span class="check-label"><span class="verdict ${row.verdict}"></span>${escapeHtml(row.label)}</span>
      <span class="check-value">${row.label === "CFA" ? cfaSwatch(sourceAnalysis?.cfaPatternHex, true) : ""}${escapeHtml(row.source)}</span>
      <span class="check-value">${row.label === "CFA" ? cfaSwatch(selection?.record.cfaPattern?.hex, true) : ""}${escapeHtml(row.shell)}</span>
      <span class="check-note">${escapeHtml(row.note)}</span>
    </div>`;
}

function renderCheckup(): void {
  applyButton.disabled = !selection || !sourceFile || !sourceAnalysis;
  if (!selection || !sourceAnalysis) {
    checkupPanel.innerHTML = `<div class="checkup-empty">${
      !selection && !sourceAnalysis ? "选一台目标相机，再放入像素源。"
        : !selection ? "还差一台目标相机。"
        : "还差一个像素源。"
    }</div>`;
    return;
  }
  const rows = buildCheckup(sourceAnalysis, selection.record);
  checkupPanel.innerHTML = `
    <div class="checkup-head"><span>项目</span><span>源</span><span>壳 · ${escapeHtml(selection.record.model)}</span><span>输出会是什么</span></div>
    ${rows.map(checkRow).join("")}`;
  refreshIcons();
}

/* ------------------------------------------------------------------ source */

async function handleSource(file: File): Promise<void> {
  sourceFile = file;
  sourceAnalysis = null;
  output = null;
  downloadOutputButton.hidden = true;
  outputReadout.innerHTML = "";
  sourceDrop.classList.add("loading");
  sourceState.textContent = "检查中";
  setStatus(`正在检查 ${file.name}`, true);
  try {
    sourceAnalysis = await inspectPixelSource(file);
    const analysis = sourceAnalysis;
    sourceReadout.innerHTML = readout([
      ["文件", analysis.fileName],
      ["机型", analysis.model],
      ["尺寸", analysis.width ? `${analysis.width}×${analysis.height}` : "解码后确定"],
      ["格式", analysis.sourceFormat],
      ["路径", analysis.decoder === "direct" ? "直接读取" : "LibRaw worker"],
      ["大小", formatBytes(analysis.fileSize)],
    ]);
    sourceState.textContent = analysis.decoder === "direct" ? "可直读" : "需解码";
    setStatus("像素源就绪");
  } catch (error) {
    sourceFile = null;
    sourceState.textContent = "无法读取";
    sourceReadout.innerHTML = `<div class="error-message"><i data-lucide="alert-triangle"></i><span>${escapeHtml(error instanceof Error ? error.message : error)}</span></div>`;
    setStatus("像素源检查失败");
  } finally {
    sourceDrop.classList.remove("loading");
    renderCheckup();
    refreshIcons();
  }
}

/* ------------------------------------------------------------------ output */

function drawThumbnail(canvas: HTMLCanvasElement, thumbnail: AppliedDng["thumbnail"]): void {
  canvas.width = thumbnail.width;
  canvas.height = thumbnail.height;
  const context = canvas.getContext("2d");
  if (!context) return;
  const image = context.createImageData(thumbnail.width, thumbnail.height);
  for (let source = 0, target = 0; source < thumbnail.rgb.length; source += 3, target += 4) {
    image.data[target] = thumbnail.rgb[source];
    image.data[target + 1] = thumbnail.rgb[source + 1];
    image.data[target + 2] = thumbnail.rgb[source + 2];
    image.data[target + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

function renderOutput(applied: AppliedDng, notes: string[]): void {
  const mapping = applied.levelMapping;
  outputReadout.innerHTML = `
    <div class="output">
      <canvas id="output-thumb" width="${applied.thumbnail.width}" height="${applied.thumbnail.height}"></canvas>
      <div class="output-body">
        <strong>${escapeHtml(applied.fileName)}</strong>
        <p>${applied.width}×${applied.height} · ${formatBytes(applied.outputBytes)} · 缩略图由这些像素现算，不是壳原来那张照片</p>
        ${notes.map((note) => `<div class="note-message"><i data-lucide="check"></i><span>${escapeHtml(note)}</span></div>`).join("")}
        <div class="note-message"><i data-lucide="check"></i><span>${
          mapping
            ? `像素已从源电平 ${escapeHtml(mapping.sourceBlack.join("/"))}–${mapping.sourceWhite} 映射到壳电平 ${escapeHtml(mapping.shellBlack.join("/"))}–${mapping.shellWhite}`
            : "源或壳缺少黑/白电平，像素逐位写入，未做电平对齐"
        }</span></div>
      </div>
    </div>`;
  drawThumbnail(document.querySelector<HTMLCanvasElement>("#output-thumb")!, applied.thumbnail);
  refreshIcons();
}

applyButton.addEventListener("click", async () => {
  if (!sourceFile || !selection || !sourceAnalysis) return;
  const inspection = sourceAnalysis;
  applyButton.disabled = true;
  setStatus(`正在套 ${selection.record.model} 壳`, true);
  try {
    const shell = await selectedShellBlob();
    const decoded = await decodePixelSource(sourceFile, inspection, (message) => setStatus(message, true));
    setStatus(`正在封装 ${decoded.width}×${decoded.height} CFA`, true);
    output = await applyDecodedRawShell(decoded, shell);
    renderOutput(output, decoded.notes ?? []);
    downloadOutputButton.hidden = false;
    setStatus(`已生成 ${output.fileName}`);
  } catch (error) {
    outputReadout.innerHTML = `<div class="error-message"><i data-lucide="alert-triangle"></i><span>${escapeHtml(error instanceof Error ? error.message : error)}</span></div>`;
    setStatus("套壳失败");
    refreshIcons();
  } finally {
    renderCheckup();
  }
});

downloadOutputButton.addEventListener("click", () => {
  if (output) downloadBlob(output.blob, output.fileName);
});

/* --------------------------------------------------------------- own shell */

async function handleExtract(file: File): Promise<void> {
  extractDrop.classList.add("loading");
  extractReadout.innerHTML = "";
  extractActions.hidden = true;
  setStatus(`正在脱壳 ${file.name}`, true);
  try {
    extracted = await extractDngShell(file);
    const { analysis, blob, manifest } = extracted;
    extractReadout.innerHTML = readout([
      ["机型", `${analysis.make} ${analysis.model}`],
      ["尺寸", `${analysis.width}×${analysis.height}`],
      ["CFA", formatCfa(analysis.cfaPatternHex)],
      ["壳包", formatBytes(blob.size)],
      ["剥离 RAW", formatBytes(manifest.removedRawBytes)],
      ["剥离预览", formatBytes(manifest.removedPreviewBytes ?? 0)],
    ]);
    extractActions.hidden = false;
    setStatus(`已生成 ${extracted.fileName}`);
  } catch (error) {
    extracted = null;
    extractReadout.innerHTML = `<div class="error-message"><i data-lucide="alert-triangle"></i><span>${escapeHtml(error instanceof Error ? error.message : error)}</span></div>`;
    setStatus("脱壳失败");
  } finally {
    extractDrop.classList.remove("loading");
    refreshIcons();
  }
}

saveShellButton.addEventListener("click", async () => {
  if (!extracted) return;
  await saveShell({
    id: extracted.record.id,
    record: extracted.record,
    blob: extracted.blob,
    createdAt: new Date().toISOString(),
  });
  await loadLocalLibrary();
  showMore = true;
  await selectShell(extracted.record.id, "local");
  setStatus("壳已存入本地壳库");
});

downloadShellButton.addEventListener("click", () => {
  if (extracted) downloadBlob(extracted.blob, extracted.fileName);
});

/* ------------------------------------------------------------------- plumb */

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function bindDropZone(label: HTMLLabelElement, input: HTMLInputElement, handler: (file: File) => Promise<void>): void {
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) void handler(file);
  });
  for (const eventName of ["dragenter", "dragover"]) {
    label.addEventListener(eventName, (event) => {
      event.preventDefault();
      label.classList.add("dragging");
    });
  }
  for (const eventName of ["dragleave", "drop"]) {
    label.addEventListener(eventName, (event) => {
      event.preventDefault();
      label.classList.remove("dragging");
    });
  }
  label.addEventListener("drop", (event) => {
    const file = (event as DragEvent).dataTransfer?.files[0];
    if (file) void handler(file);
  });
}

async function loadLocalLibrary(): Promise<void> {
  localShells = await listShells();
  renderCameras();
}

toggleMore.addEventListener("click", () => {
  showMore = !showMore;
  renderCameras();
});

// A thrown render must say so instead of leaving an empty panel behind.
window.addEventListener("error", (event) => {
  setStatus(`界面出错：${event.message}`);
});
window.addEventListener("unhandledrejection", (event) => {
  setStatus(`界面出错：${event.reason instanceof Error ? event.reason.message : String(event.reason)}`);
});

bindDropZone(sourceDrop, sourceInput, handleSource);
bindDropZone(extractDrop, extractInput, handleExtract);

async function bootstrap(): Promise<void> {
  setStatus("正在读取壳目录", true);
  try {
    const response = await fetch("catalog.json");
    if (!response.ok) throw new Error(`catalog.json HTTP ${response.status}`);
    catalog = await response.json();
    setStatus(`壳目录就绪，共 ${catalog.shells.length} 个`);
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error));
  }
  // Public shells are painted before IndexedDB is touched: a storage layer that
  // is blocked, slow, or simply never answers (private windows, headless
  // browsers) must not hold up the whole interface.
  renderCameras();
  renderCheckup();
  refreshIcons();

  loadLocalLibrary().catch((error) => {
    setStatus(`本地壳库不可用，公开壳仍可使用：${error instanceof Error ? error.message : String(error)}`);
  });
}

void bootstrap();
