import {
  AlertTriangle,
  Archive,
  Check,
  ChevronRight,
  Cpu,
  Database,
  Download,
  FileArchive,
  FileInput,
  HardDrive,
  Library,
  LoaderCircle,
  PackageOpen,
  ShieldCheck,
  Trash2,
  Upload,
  createIcons,
} from "lucide";
import {
  applyDecodedRawShell,
  extractDngShell,
  type AppliedDng,
  type DngAnalysis,
  type ExtractedShell,
  type ShellCatalog,
  type ShellRecord,
} from "./dng";
import { getShell, listShells, removeShell, saveShell, type StoredShell } from "./library";
import { decodePixelSource, inspectPixelSource, type PixelSourceInspection } from "./raw-source";
import "./style.css";

const iconSet = {
  AlertTriangle,
  Archive,
  Check,
  ChevronRight,
  Cpu,
  Database,
  Download,
  FileArchive,
  FileInput,
  HardDrive,
  Library,
  LoaderCircle,
  PackageOpen,
  ShieldCheck,
  Trash2,
  Upload,
};

interface Selection {
  record: ShellRecord;
  location: "public" | "local";
}

type ShellLoadState = "deferred" | "loading" | "ready" | "error";

const app = document.querySelector<HTMLDivElement>("#app")!;
app.innerHTML = `
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark"><i data-lucide="package-open"></i></div>
        <div><strong>DNG Shell Lab</strong><span>Browser pipeline</span></div>
      </div>
      <div class="runtime-badges">
        <span><i data-lucide="shield-check"></i> Local only</span>
        <span><i data-lucide="cpu"></i> LibRaw WASM</span>
      </div>
    </header>

    <div class="workspace">
      <aside class="library-panel">
        <div class="panel-heading">
          <div><span class="eyebrow">SHELL LIBRARY</span><h1>壳库</h1></div>
          <div class="library-total" id="library-total">0</div>
        </div>
        <div class="library-scroll">
          <section class="library-group">
            <div class="group-title"><span>公开样本</span><span id="public-count">0</span></div>
            <div id="public-shells" class="shell-list"></div>
          </section>
          <section class="library-group">
            <div class="group-title"><span>本地壳</span><span id="local-count">0</span></div>
            <div id="local-shells" class="shell-list"></div>
          </section>
        </div>
      </aside>

      <main class="main-stage">
        <section class="selected-shell-band" id="selected-shell">
          <div class="selected-empty"><i data-lucide="library"></i><span>选择一个目标壳</span></div>
        </section>

        <div class="workflow-grid">
          <section class="tool-pane" id="extract-pane">
            <div class="tool-title">
              <div><span class="step-number">01</span><h2>脱数组</h2></div>
              <span class="tool-state" id="extract-state">待输入</span>
            </div>
            <label class="drop-zone" id="extract-drop" for="extract-file">
              <input id="extract-file" type="file" accept=".dng,image/x-adobe-dng" />
              <i data-lucide="upload"></i>
              <strong>载入 DNG</strong>
              <span>主 RAW strip / tile 将从壳包排除</span>
            </label>
            <div class="result-surface" id="extract-result"></div>
            <div class="command-row" id="extract-actions" hidden>
              <button class="button secondary" id="save-shell"><i data-lucide="database"></i><span>存入本地壳库</span></button>
              <button class="button icon-command" id="download-shell" title="下载壳包"><i data-lucide="download"></i></button>
            </div>
          </section>

          <section class="tool-pane" id="apply-pane">
            <div class="tool-title">
              <div><span class="step-number">02</span><h2>直接套壳</h2></div>
              <span class="tool-state" id="apply-state">待输入</span>
            </div>
            <label class="drop-zone" id="source-drop" for="source-file">
              <input id="source-file" type="file" accept=".dng,.arw,.rw2,.nef,.raf,.cr2,.cr3,image/x-adobe-dng" />
              <i data-lucide="file-input"></i>
              <strong>载入像素源 RAW / DNG</strong>
              <span>未压缩 DNG 直读；压缩 RAW 由 WASM 解包</span>
            </label>
            <div class="result-surface" id="source-result"></div>
            <div class="command-row apply-commands">
              <button class="button primary" id="apply-shell" disabled><i data-lucide="package-open"></i><span>生成套壳 DNG</span></button>
              <button class="button icon-command" id="download-output" title="下载输出 DNG" hidden><i data-lucide="download"></i></button>
            </div>
          </section>
        </div>

        <section class="capability-band">
          <div class="capability-title"><span class="eyebrow">DEPLOYMENT GATE</span><h2>浏览器部署判定</h2></div>
          <div class="capability-grid">
            <div><i data-lucide="check"></i><span>IFD 与壳包</span><strong>TypeScript 可直接运行</strong></div>
            <div><i data-lucide="check"></i><span>大文件输出</span><strong>Blob 零上传生成</strong></div>
            <div><i data-lucide="check"></i><span>本地壳库</span><strong>IndexedDB 持久化</strong></div>
            <div><i data-lucide="check"></i><span>压缩 RAW 解码</span><strong>LibRaw WASM 已接入</strong></div>
          </div>
        </section>
      </main>
    </div>

    <footer class="statusbar">
      <div id="status"><span class="status-dot"></span><span>就绪</span></div>
      <div id="memory-note">文件不会离开浏览器</div>
    </footer>
  </div>
`;

const publicList = document.querySelector<HTMLDivElement>("#public-shells")!;
const localList = document.querySelector<HTMLDivElement>("#local-shells")!;
const selectedShell = document.querySelector<HTMLElement>("#selected-shell")!;
const extractInput = document.querySelector<HTMLInputElement>("#extract-file")!;
const sourceInput = document.querySelector<HTMLInputElement>("#source-file")!;
const extractDrop = document.querySelector<HTMLLabelElement>("#extract-drop")!;
const sourceDrop = document.querySelector<HTMLLabelElement>("#source-drop")!;
const extractResult = document.querySelector<HTMLDivElement>("#extract-result")!;
const sourceResult = document.querySelector<HTMLDivElement>("#source-result")!;
const extractState = document.querySelector<HTMLSpanElement>("#extract-state")!;
const applyState = document.querySelector<HTMLSpanElement>("#apply-state")!;
const extractActions = document.querySelector<HTMLDivElement>("#extract-actions")!;
const saveShellButton = document.querySelector<HTMLButtonElement>("#save-shell")!;
const downloadShellButton = document.querySelector<HTMLButtonElement>("#download-shell")!;
const applyButton = document.querySelector<HTMLButtonElement>("#apply-shell")!;
const downloadOutputButton = document.querySelector<HTMLButtonElement>("#download-output")!;

let catalog: ShellCatalog = { format: "", shellCount: 0, shells: [] };
let localShells: StoredShell[] = [];
let selection: Selection | null = null;
let extracted: ExtractedShell | null = null;
let sourceFile: File | null = null;
let sourceAnalysis: PixelSourceInspection | null = null;
let output: AppliedDng | null = null;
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
  status.classList.toggle("busy", busy);
  status.innerHTML = `${busy ? '<i data-lucide="loader-circle"></i>' : '<span class="status-dot"></span>'}<span>${escapeHtml(message)}</span>`;
  refreshIcons();
}

function shellRow(record: ShellRecord, location: "public" | "local"): string {
  const selected = selection?.record.id === record.id && selection.location === location;
  return `
    <div class="shell-row ${selected ? "selected" : ""}" data-shell-id="${escapeHtml(record.id)}" data-location="${location}">
      <button class="shell-select" aria-label="选择 ${escapeHtml(record.model)}">
        <span class="shell-camera">${escapeHtml(record.make)}</span>
        <strong>${escapeHtml(record.model)}</strong>
        <span>${record.width}×${record.height} · ${record.compressionName}</span>
      </button>
      <div class="shell-size"><strong>${formatBytes(record.packageBytes)}</strong><span>${(record.shellRatio * 100).toFixed(2)}%</span></div>
      ${location === "local" ? '<button class="row-icon delete-shell" title="删除本地壳"><i data-lucide="trash-2"></i></button>' : '<i class="row-arrow" data-lucide="chevron-right"></i>'}
    </div>`;
}

function renderLibrary(): void {
  publicList.innerHTML = catalog.shells.map((record) => shellRow(record, "public")).join("");
  localList.innerHTML = localShells.length
    ? localShells.map((item) => shellRow(item.record, "local")).join("")
    : '<div class="library-empty">尚无本地壳</div>';
  document.querySelector("#public-count")!.textContent = String(catalog.shells.length);
  document.querySelector("#local-count")!.textContent = String(localShells.length);
  document.querySelector("#library-total")!.textContent = String(catalog.shells.length + localShells.length);
  document.querySelectorAll<HTMLElement>(".shell-row").forEach((row) => {
    row.querySelector(".shell-select")?.addEventListener("click", () => selectShell(row.dataset.shellId!, row.dataset.location as "public" | "local"));
    row.querySelector(".delete-shell")?.addEventListener("click", async (event) => {
      event.stopPropagation();
      await removeShell(row.dataset.shellId!);
      if (selection?.record.id === row.dataset.shellId && selection?.location === "local") selection = null;
      await loadLocalLibrary();
      renderSelection();
    });
  });
  refreshIcons();
}

function renderSelection(): void {
  if (!selection) {
    selectedShell.innerHTML = '<div class="selected-empty"><i data-lucide="library"></i><span>选择一个目标壳</span></div>';
    applyButton.disabled = true;
    refreshIcons();
    return;
  }
  const record = selection.record;
  const loadState = selection.location === "local"
    ? "本地可用"
    : publicShellStates.get(record.id) === "loading"
      ? "加载中"
      : publicShellStates.get(record.id) === "ready"
        ? "已缓存"
        : publicShellStates.get(record.id) === "error"
          ? "加载失败"
          : "按需加载";
  selectedShell.innerHTML = `
    <div class="selected-identity">
      <span class="eyebrow">TARGET SHELL · ${selection.location === "public" ? "PUBLIC · LAZY" : "LOCAL"}</span>
      <div><h2>${escapeHtml(record.model)}</h2><span>${escapeHtml(record.make)}</span></div>
    </div>
    <div class="selected-metrics">
      <div><span>RAW</span><strong>${record.width}×${record.height}</strong></div>
      <div><span>壳包</span><strong>${formatBytes(record.packageBytes)}</strong></div>
      <div><span>原文件占比</span><strong>${(record.shellRatio * 100).toFixed(2)}%</strong></div>
      <div><span>载入状态</span><strong>${loadState}</strong></div>
    </div>
    <button class="button icon-command selected-download" id="selected-download" title="下载目标壳"><i data-lucide="download"></i></button>`;
  document.querySelector("#selected-download")!.addEventListener("click", async () => {
    try {
      const blob = await selectedShellBlob();
      downloadBlob(blob, record.file);
      setStatus(`${record.model} 壳已载入并缓存`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    }
  });
  updateApplyAvailability();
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
  renderLibrary();
  renderSelection();
}

async function selectedShellBlob(): Promise<Blob> {
  if (!selection) throw new Error("尚未选择目标壳");
  if (selection.location === "public") {
    const selected = selection;
    const cached = publicShellCache.get(selected.record.id);
    if (cached) return cached;
    publicShellStates.set(selected.record.id, "loading");
    renderSelection();
    setStatus(`正在按需载入 ${selected.record.model} 壳`, true);
    try {
      const response = await fetch(`shells/${encodeURIComponent(selected.record.file)}`);
      if (!response.ok) throw new Error(`读取公开壳失败: HTTP ${response.status}`);
      const blob = await response.blob();
      if (blob.size !== selected.record.packageBytes) {
        throw new Error(`壳包长度 ${blob.size} 与目录 ${selected.record.packageBytes} 不一致`);
      }
      publicShellCache.set(selected.record.id, blob);
      publicShellStates.set(selected.record.id, "ready");
      if (selection?.record.id === selected.record.id && selection.location === "public") renderSelection();
      return blob;
    } catch (error) {
      publicShellStates.set(selected.record.id, "error");
      if (selection?.record.id === selected.record.id && selection.location === "public") renderSelection();
      throw error;
    }
  }
  const item = await getShell(selection.record.id);
  if (!item) throw new Error("本地壳已不存在");
  return item.blob;
}

function metricGrid(analysis: DngAnalysis, packageBytes?: number): string {
  return `
    <div class="metric-grid">
      <div><span>机型</span><strong>${escapeHtml(analysis.model)}</strong></div>
      <div><span>RAW 尺寸</span><strong>${analysis.width}×${analysis.height}</strong></div>
      <div><span>主数组</span><strong>${formatBytes(analysis.rawPayloadBytes)}</strong></div>
      <div><span>${packageBytes ? "壳包" : "壳数据"}</span><strong>${formatBytes(packageBytes ?? analysis.shellBytes)}</strong></div>
      <div><span>占比</span><strong>${((packageBytes ?? analysis.shellBytes) / analysis.fileSize * 100).toFixed(2)}%</strong></div>
      <div><span>存储</span><strong>${analysis.compressionName} / ${analysis.storageSegmentCount}</strong></div>
    </div>`;
}

function sourceMetricGrid(analysis: PixelSourceInspection): string {
  const dimensions = analysis.width && analysis.height
    ? `${analysis.width}×${analysis.height}`
    : "解码时读取";
  const rawBytes = analysis.rawPayloadBytes ? formatBytes(analysis.rawPayloadBytes) : "解码时确定";
  return `
    <div class="metric-grid">
      <div><span>机型</span><strong>${escapeHtml(analysis.model)}</strong></div>
      <div><span>RAW 尺寸</span><strong>${dimensions}</strong></div>
      <div><span>解码数组</span><strong>${rawBytes}</strong></div>
      <div><span>输入文件</span><strong>${formatBytes(analysis.fileSize)}</strong></div>
      <div><span>路径</span><strong>${analysis.decoder === "direct" ? "直接读取" : "WASM worker"}</strong></div>
      <div><span>格式</span><strong>${escapeHtml(analysis.sourceFormat)}</strong></div>
    </div>`;
}

async function handleExtract(file: File): Promise<void> {
  extractState.textContent = "处理中";
  extractDrop.classList.add("loading");
  extractResult.innerHTML = "";
  extractActions.hidden = true;
  setStatus(`正在脱数组: ${file.name}`, true);
  try {
    extracted = await extractDngShell(file);
    extractResult.innerHTML = metricGrid(extracted.analysis, extracted.blob.size);
    extractActions.hidden = false;
    extractState.textContent = "已完成";
    extractState.className = "tool-state success";
    setStatus(`已生成 ${extracted.fileName}`);
  } catch (error) {
    extracted = null;
    extractState.textContent = "失败";
    extractState.className = "tool-state error";
    extractResult.innerHTML = `<div class="error-message"><i data-lucide="alert-triangle"></i><span>${escapeHtml(error instanceof Error ? error.message : error)}</span></div>`;
    setStatus("脱数组失败");
  } finally {
    extractDrop.classList.remove("loading");
    refreshIcons();
  }
}

async function handleSource(file: File): Promise<void> {
  sourceFile = file;
  sourceAnalysis = null;
  output = null;
  downloadOutputButton.hidden = true;
  sourceDrop.classList.add("loading");
  applyState.textContent = "检查中";
  setStatus(`正在检查像素源: ${file.name}`, true);
  try {
    sourceAnalysis = await inspectPixelSource(file);
    const direct = sourceAnalysis.decoder === "direct";
    sourceResult.innerHTML = `${sourceMetricGrid(sourceAnalysis)}
      <div class="eligibility ok">
        <i data-lucide="check"></i>
        <span>${direct ? "可直接进入浏览器套壳" : "压缩源可由 LibRaw WASM 解成 16-bit CFA"}</span>
      </div>`;
    applyState.textContent = direct ? "可直套" : "WASM 就绪";
    applyState.className = "tool-state success";
    setStatus(direct ? "像素源可直接读取" : "压缩像素源可用");
  } catch (error) {
    applyState.textContent = "失败";
    applyState.className = "tool-state error";
    sourceResult.innerHTML = `<div class="error-message"><i data-lucide="alert-triangle"></i><span>${escapeHtml(error instanceof Error ? error.message : error)}</span></div>`;
    setStatus("像素源检查失败");
  } finally {
    sourceDrop.classList.remove("loading");
    updateApplyAvailability();
    refreshIcons();
  }
}

function updateApplyAvailability(): void {
  applyButton.disabled = !selection || !sourceFile || !sourceAnalysis;
}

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
    const file = event.dataTransfer?.files[0];
    if (file) void handler(file);
  });
}

async function loadLocalLibrary(): Promise<void> {
  localShells = await listShells();
  renderLibrary();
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
  await selectShell(extracted.record.id, "local");
  setStatus("壳包已写入 IndexedDB");
});

downloadShellButton.addEventListener("click", () => {
  if (extracted) downloadBlob(extracted.blob, extracted.fileName);
});

applyButton.addEventListener("click", async () => {
  if (!sourceFile || !selection || !sourceAnalysis) return;
  const inspection = sourceAnalysis;
  applyButton.disabled = true;
  applyState.textContent = "生成中";
  setStatus(`正在套用 ${selection.record.model} 壳`, true);
  try {
    const shell = await selectedShellBlob();
    const decoded = await decodePixelSource(sourceFile, inspection, (message) => setStatus(message, true));
    setStatus(`正在封装 ${decoded.width}×${decoded.height} CFA`, true);
    output = await applyDecodedRawShell(decoded, shell);
    sourceResult.insertAdjacentHTML("beforeend", `
      <div class="output-result"><i data-lucide="file-archive"></i><div><span>输出</span><strong>${escapeHtml(output.fileName)}</strong><small>${output.width}×${output.height} · ${formatBytes(output.outputBytes)}</small></div></div>`);
    // Cropping and level remapping both change the pixels that get written, so
    // neither may happen silently.
    for (const note of decoded.notes ?? []) {
      sourceResult.insertAdjacentHTML("beforeend", `<div class="note-message"><i data-lucide="crop"></i><span>${escapeHtml(note)}</span></div>`);
    }
    const mapping = output.levelMapping;
    sourceResult.insertAdjacentHTML("beforeend", mapping
      ? `<div class="note-message"><i data-lucide="sliders"></i><span>像素已从源电平 ${escapeHtml(mapping.sourceBlack.join("/"))}–${mapping.sourceWhite} 线性映射到壳电平 ${escapeHtml(mapping.shellBlack.join("/"))}–${mapping.shellWhite}</span></div>`
      : `<div class="note-message"><i data-lucide="alert-triangle"></i><span>源或壳缺少黑/白电平，像素逐位写入，未做电平对齐</span></div>`);
    downloadOutputButton.hidden = false;
    applyState.textContent = "已生成";
    applyState.className = "tool-state success";
    setStatus(`已生成 ${output.fileName}`);
  } catch (error) {
    applyState.textContent = "失败";
    applyState.className = "tool-state error";
    sourceResult.insertAdjacentHTML("beforeend", `<div class="error-message"><i data-lucide="alert-triangle"></i><span>${escapeHtml(error instanceof Error ? error.message : error)}</span></div>`);
    setStatus("套壳失败");
  } finally {
    updateApplyAvailability();
    refreshIcons();
  }
});

downloadOutputButton.addEventListener("click", () => {
  if (output) downloadBlob(output.blob, output.fileName);
});

bindDropZone(extractDrop, extractInput, handleExtract);
bindDropZone(sourceDrop, sourceInput, handleSource);

async function bootstrap(): Promise<void> {
  setStatus("正在载入壳库", true);
  const response = await fetch("catalog.json");
  if (!response.ok) throw new Error(`catalog.json: HTTP ${response.status}`);
  catalog = await response.json() as ShellCatalog;
  localShells = await listShells();
  renderLibrary();
  if (catalog.shells[0]) await selectShell(catalog.shells[0].id, "public");
  setStatus(`已载入 ${catalog.shells.length} 个公开壳`);
}

refreshIcons();
void bootstrap().catch((error) => {
  setStatus(error instanceof Error ? error.message : String(error));
});
