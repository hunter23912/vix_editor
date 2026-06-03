import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import "./App.css";

type AdjustmentParams = {
  grayLow: number;
  grayHigh: number;
  gamma: number;
  invert: boolean;
};

type VixFileSummary = {
  path: string;
  fileName: string;
  valid: boolean;
  error?: string;
  width: number;
  height: number;
  layers: number;
  energy: number;
  view: number;
  fileType: number;
  channels: number;
  min: number;
  max: number;
  mean: number;
  extraBytes: number;
  fileSize: number;
};

type VixDocumentMeta = VixFileSummary & {
  pixels: number[];
};

type SaveResult = {
  targetPath: string;
  bytesWritten: number;
  changedPixels: number;
};

type ScanProgress = {
  current: number;
  total: number;
  fileName: string;
};

const DEFAULT_DIR = "D:\\Desktop\\Apps\\微观现测\\图像灰度调整";
const IDENTITY_PARAMS: AdjustmentParams = {
  grayLow: 0,
  grayHigh: 65535,
  gamma: 1,
  invert: false,
};

function App() {
  const [dirPath, setDirPath] = useState(DEFAULT_DIR);
  const [files, setFiles] = useState<VixFileSummary[]>([]);
  const [activePath, setActivePath] = useState("");
  const [documents, setDocuments] = useState<Record<string, VixDocumentMeta>>(
    {},
  );
  const [paramsByPath, setParamsByPath] = useState<
    Record<string, AdjustmentParams>
  >({});
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(new Set());
  const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("输入目录后扫描 .vix 文件。");
  const [scanProgress, setScanProgress] = useState<ScanProgress | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const activeDoc = activePath ? documents[activePath] : undefined;
  const activeParams = activePath ? paramsByPath[activePath] : undefined;
  const validFiles = useMemo(() => files.filter((file) => file.valid), [files]);
  const activeFileIndex = useMemo(
    () => validFiles.findIndex((file) => file.path === activePath),
    [activePath, validFiles],
  );
  const checkedValidPaths = useMemo(
    () =>
      validFiles
        .filter((file) => checkedPaths.has(file.path))
        .map((file) => file.path),
    [checkedPaths, validFiles],
  );

  const histogram = useMemo(() => {
    if (!activeDoc) return [];
    const bins = new Array(64).fill(0);
    const span = Math.max(1, activeDoc.max - activeDoc.min);
    for (const value of activeDoc.pixels) {
      const index = Math.min(
        63,
        Math.floor(((value - activeDoc.min) / span) * 63),
      );
      bins[index] += 1;
    }
    const maxBin = Math.max(...bins, 1);
    return bins.map((value) => value / maxBin);
  }, [activeDoc]);

  useEffect(() => {
    if (!activeDoc || !activeParams || !canvasRef.current) return;

    const canvas = canvasRef.current;
    canvas.width = activeDoc.width;
    canvas.height = activeDoc.height;
    const context = canvas.getContext("2d");
    if (!context) return;

    const image = context.createImageData(activeDoc.width, activeDoc.height);
    const output = image.data;
    for (let index = 0; index < activeDoc.pixels.length; index += 1) {
      const gray = adjustToByte(activeDoc.pixels[index], activeParams);
      const outIndex = index * 4;
      output[outIndex] = gray;
      output[outIndex + 1] = gray;
      output[outIndex + 2] = gray;
      output[outIndex + 3] = 255;
    }
    context.putImageData(image, 0, 0);
  }, [activeDoc, activeParams]);

  useEffect(() => {
    if (!activeDoc) return;
    window.setTimeout(() => fitToView(activeDoc), 0);
  }, [activeDoc?.path]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    listen<ScanProgress>("scan-progress", (event) => {
      setScanProgress(event.payload);
      setStatus(
        `正在扫描 ${event.payload.current}/${event.payload.total}: ${event.payload.fileName}`,
      );
    }).then((unlisten) => {
      cleanup = unlisten;
    });

    return () => cleanup?.();
  }, []);

  async function chooseDirectory() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: dirPath,
        title: "选择 VIX 文件目录",
      });
      if (typeof selected === "string" && selected.length > 0) {
        setDirPath(selected);
        setStatus("已选择目录，点击扫描读取 .vix 文件。");
      }
    } catch (error) {
      setStatus(String(error));
    }
  }

  async function scanDirectory() {
    setLoading(true);
    setScanProgress({ current: 0, total: 0, fileName: "" });
    setStatus("正在扫描目录...");
    try {
      const result = await invoke<VixFileSummary[]>("scan_vix_dir", {
        path: dirPath,
      });
      setFiles(result);
      setDocuments({});
      setParamsByPath({});
      setDirtyPaths(new Set());
      setCheckedPaths(
        new Set(result.filter((file) => file.valid).map((file) => file.path)),
      );
      const first = result.find((file) => file.valid);
      setActivePath(first?.path ?? "");
      setStatus(
        `已扫描 ${result.length} 个 .vix 文件，其中 ${result.filter((file) => file.valid).length} 个可读取。`,
      );
      if (first) {
        await loadDocument(first.path, first);
      }
    } catch (error) {
      setStatus(String(error));
    } finally {
      setScanProgress(null);
      setLoading(false);
    }
  }

  async function loadDocument(
    path: string,
    summary?: VixFileSummary,
    force = false,
  ) {
    setActivePath(path);
    if (documents[path] && !force) return;

    setLoading(true);
    setStatus(`正在读取 ${summary?.fileName ?? fileNameOf(path)}...`);
    try {
      const document = await invoke<VixDocumentMeta>("load_vix", { path });
      setDocuments((current) => ({ ...current, [path]: document }));
      setParamsByPath((current) => ({
        ...current,
        [path]: current[path] ?? defaultParamsFor(document),
      }));
      setStatus(
        `已读取 ${document.fileName}，${document.width} x ${document.height}，灰度 ${document.min}-${document.max}。`,
      );
    } catch (error) {
      setStatus(String(error));
    } finally {
      setLoading(false);
    }
  }

  function fitToView(document = activeDoc) {
    const viewport = viewportRef.current;
    if (!viewport || !document) return;
    const nextZoom = Math.min(
      2,
      Math.max(
        0.08,
        Math.min(
          (viewport.clientWidth - 48) / document.width,
          (viewport.clientHeight - 48) / document.height,
        ),
      ),
    );
    setZoom(Number.isFinite(nextZoom) ? nextZoom : 1);
    setPan({ x: 0, y: 0 });
  }

  function updateCurrentParams(patch: Partial<AdjustmentParams>) {
    if (!activePath) return;
    setParamsByPath((current) => {
      const next = normalizeParams({
        ...(current[activePath] ?? IDENTITY_PARAMS),
        ...patch,
      });
      return { ...current, [activePath]: next };
    });
    setDirtyPaths((current) => new Set(current).add(activePath));
  }

  async function applyParamsTo(paths: string[]) {
    if (!activeParams || paths.length === 0) return;
    const copied = { ...activeParams };
    await invoke("apply_params", { paths, params: rustParams(copied) });
    setParamsByPath((current) => {
      const next = { ...current };
      for (const path of paths) next[path] = copied;
      return next;
    });
    setDirtyPaths((current) => {
      const next = new Set(current);
      for (const path of paths) next.add(path);
      return next;
    });
    setStatus(`已把当前参数应用到 ${paths.length} 个文件。`);
  }

  async function saveSelectedInPlace() {
    if (!activeParams || checkedValidPaths.length === 0) return;
    setLoading(true);
    try {
      let saved = 0;
      for (const path of checkedValidPaths) {
        const params = paramsByPath[path] ?? activeParams;
        const result = await saveOne(path, path, params, false);
        if (result) saved += 1;
      }
      setDocuments((current) => {
        const next = { ...current };
        for (const path of checkedValidPaths) delete next[path];
        return next;
      });
      setParamsByPath((current) => {
        const next = { ...current };
        for (const path of checkedValidPaths) delete next[path];
        return next;
      });
      if (checkedValidPaths.includes(activePath)) {
        await loadDocument(activePath, undefined, true);
      }
      setStatus(`已覆盖保存 ${saved} 个选中文件。`);
    } finally {
      setLoading(false);
    }
  }

  async function saveAdjustedAsCopies() {
    const targets = Array.from(dirtyPaths).filter((path) => paramsByPath[path]);
    if (targets.length === 0) {
      setStatus("没有待保存的调整。");
      return;
    }
    setLoading(true);
    try {
      for (const path of targets) {
        await saveOne(path, defaultTargetPath(path), paramsByPath[path], false);
      }
      setStatus(`已另存 ${targets.length} 个调整后的 VIX 文件。`);
    } finally {
      setLoading(false);
    }
  }

  async function saveOne(
    path: string,
    targetPath: string,
    params: AdjustmentParams,
    updateMessage = true,
  ) {
    try {
      const result = await invoke<SaveResult>("save_vix_as", {
        sourcePath: path,
        targetPath,
        layerPolicy: "all",
        params: rustParams(params),
      });
      setDirtyPaths((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
      if (updateMessage) {
        setStatus(
          `已保存 ${fileNameOf(result.targetPath)}，改变 ${result.changedPixels.toLocaleString()} 个像素。`,
        );
      }
      return result;
    } catch (error) {
      setStatus(String(error));
      return null;
    }
  }

  function toggleChecked(path: string) {
    setCheckedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleAllChecked() {
    setCheckedPaths((current) => {
      if (current.size === validFiles.length) return new Set();
      return new Set(validFiles.map((file) => file.path));
    });
  }

  return (
    <main className="app-shell">
      <aside className="file-pane">
        <div className="brand-row">
          <div>
            <h1>VIX Editor</h1>
            <p>批量预览与灰度写回</p>
          </div>
          <span className={loading ? "live-dot busy" : "live-dot"} />
        </div>

        <label className="path-field">
          <span>目录</span>
          <input
            value={dirPath}
            readOnly
            onClick={chooseDirectory}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                chooseDirectory();
              }
            }}
            title="点击选择目录"
          />
        </label>
        <div className="button-row">
          <button type="button" onClick={scanDirectory} disabled={loading}>
            扫描
          </button>
          <button
            type="button"
            onClick={toggleAllChecked}
            disabled={validFiles.length === 0}
          >
            {checkedPaths.size === validFiles.length ? "取消全选" : "全选"}
          </button>
        </div>
        <div className="file-summary">
          <span>共 {validFiles.length} 项</span>
          <span>
            {activeFileIndex >= 0
              ? `当前 ${activeFileIndex + 1}/${validFiles.length}`
              : "未选中"}
          </span>
          <span>已选 {checkedValidPaths.length}</span>
        </div>
        {scanProgress && (
          <div className="scan-progress">
            <progress
              value={scanProgress.current}
              max={scanProgress.total || 1}
            />
            <span>
              {scanProgress.total > 0
                ? `${scanProgress.current}/${scanProgress.total} ${scanProgress.fileName}`
                : "正在收集文件..."}
            </span>
          </div>
        )}

        <div className="file-list">
          {files.map((file) => (
            <button
              type="button"
              key={file.path}
              className={`file-item ${file.path === activePath ? "active" : ""} ${!file.valid ? "invalid" : ""}`}
              onClick={() => file.valid && loadDocument(file.path, file)}
              disabled={!file.valid}
              title={file.error ?? file.path}
            >
              <input
                type="checkbox"
                checked={checkedPaths.has(file.path)}
                disabled={!file.valid}
                onChange={(event) => {
                  event.stopPropagation();
                  toggleChecked(file.path);
                }}
                onClick={(event) => event.stopPropagation()}
              />
              <span className="file-text">
                <strong>{file.fileName}</strong>
                <small>
                  {file.valid
                    ? `${file.width} x ${file.height} · ${file.min}-${file.max}`
                    : file.error}
                </small>
              </span>
              {dirtyPaths.has(file.path) && (
                <span className="dirty-mark">已调</span>
              )}
            </button>
          ))}
        </div>
      </aside>

      <section className="viewer-pane">
        <div className="viewer-toolbar">
          <div>
            <strong>{activeDoc?.fileName ?? "未选择 VIX 文件"}</strong>
            <span>
              {activeDoc
                ? `${activeDoc.width} x ${activeDoc.height} · 均值 ${activeDoc.mean.toFixed(1)} · 尾部 ${activeDoc.extraBytes} bytes`
                : "扫描目录后从左侧列表选择文件"}
            </span>
          </div>
          <div className="zoom-tools">
            <button
              type="button"
              onClick={() => setZoom((value) => clamp(value * 0.8, 0.05, 8))}
            >
              缩小
            </button>
            <button type="button" onClick={() => fitToView()}>
              适配
            </button>
            <button
              type="button"
              onClick={() => setZoom((value) => clamp(value * 1.25, 0.05, 8))}
            >
              放大
            </button>
            <span>{Math.round(zoom * 100)}%</span>
          </div>
        </div>

        <div
          className="canvas-viewport"
          ref={viewportRef}
          onWheel={(event) => {
            event.preventDefault();
            setZoom((value) =>
              clamp(value * (event.deltaY > 0 ? 0.9 : 1.1), 0.05, 8),
            );
          }}
          onMouseDown={(event) => {
            setIsDragging(true);
            dragRef.current = {
              x: event.clientX,
              y: event.clientY,
              panX: pan.x,
              panY: pan.y,
            };
          }}
          onMouseMove={(event) => {
            if (!isDragging) return;
            const start = dragRef.current;
            setPan({
              x: start.panX + event.clientX - start.x,
              y: start.panY + event.clientY - start.y,
            });
          }}
          onMouseUp={() => setIsDragging(false)}
          onMouseLeave={() => setIsDragging(false)}
        >
          {activeDoc ? (
            <canvas
              ref={canvasRef}
              style={{
                transform: `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              }}
            />
          ) : (
            <div className="empty-state">
              <strong>等待图像</strong>
              <span>扫描目录并选择一个 .vix 文件。</span>
            </div>
          )}
        </div>
      </section>

      <aside className="control-pane">
        <div className="status-line">{status}</div>

        <section className="panel">
          <h2>灰度参数</h2>
          <GrayRangeControl
            low={activeParams?.grayLow ?? 0}
            high={activeParams?.grayHigh ?? 65535}
            disabled={!activeDoc}
            onChange={(grayLow, grayHigh) =>
              updateCurrentParams({ grayLow, grayHigh })
            }
          />
          <NumberControl
            label="Gamma"
            value={activeParams?.gamma ?? 1}
            min={0.1}
            max={5}
            step={0.05}
            disabled={!activeDoc}
            onChange={(value) => updateCurrentParams({ gamma: value })}
          />
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={activeParams?.invert ?? false}
              disabled={!activeDoc}
              onChange={(event) =>
                updateCurrentParams({ invert: event.currentTarget.checked })
              }
            />
            <span>反相显示并写回</span>
          </label>
          <div className="button-row stack">
            <button
              type="button"
              disabled={!activeDoc}
              onClick={() =>
                activeDoc && updateCurrentParams(defaultParamsFor(activeDoc))
              }
            >
              自动灰度
            </button>
            <button
              type="button"
              disabled={!activeDoc}
              onClick={() => updateCurrentParams(IDENTITY_PARAMS)}
            >
              原始直通
            </button>
          </div>
        </section>

        <section className="panel">
          <h2>直方图</h2>
          <div className="histogram">
            {histogram.map((value, index) => (
              <span
                key={index}
                style={{ height: `${Math.max(4, value * 100)}%` }}
              />
            ))}
          </div>
          <div className="metric-grid">
            <Metric label="最小" value={activeDoc?.min ?? 0} />
            <Metric label="最大" value={activeDoc?.max ?? 0} />
            <Metric
              label="均值"
              value={activeDoc ? activeDoc.mean.toFixed(1) : "0"}
            />
            <Metric
              label="文件"
              value={activeDoc ? formatBytes(activeDoc.fileSize) : "0 B"}
            />
          </div>
        </section>

        <section className="panel">
          <h2>批量与保存</h2>
          <div className="button-row stack">
            <button
              type="button"
              disabled={!activeDoc || checkedValidPaths.length === 0 || loading}
              onClick={saveSelectedInPlace}
            >
              保存选中
            </button>
            <button
              type="button"
              disabled={!activeDoc || validFiles.length === 0}
              onClick={() => applyParamsTo(validFiles.map((file) => file.path))}
            >
              应用到全部
            </button>
            <button
              type="button"
              disabled={dirtyPaths.size === 0 || loading}
              onClick={saveAdjustedAsCopies}
            >
              另存为
            </button>
          </div>
          <p className="save-hint">
            保存选中会直接覆盖原文件；另存为会输出同目录{" "}
            <code>_edited.vix</code>。
          </p>
        </section>
      </aside>
    </main>
  );
}

type NumberControlProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  onChange: (value: number) => void;
};

function GrayRangeControl({
  low,
  high,
  disabled,
  onChange,
}: {
  low: number;
  high: number;
  disabled: boolean;
  onChange: (low: number, high: number) => void;
}) {
  const normalizedLow = clamp(Math.round(low), 0, 65534);
  const normalizedHigh = clamp(Math.round(high), normalizedLow + 1, 65535);
  const lowPercent = (normalizedLow / 65535) * 100;
  const highPercent = (normalizedHigh / 65535) * 100;

  return (
    <div className="gray-range-control">
      <div className="gray-range-header">
        <span>灰度范围</span>
        <strong>
          {normalizedLow} - {normalizedHigh}
        </strong>
      </div>
      <div
        className="range-pair"
        style={
          {
            "--range-low": `${lowPercent}%`,
            "--range-high": `${highPercent}%`,
          } as CSSProperties
        }
      >
        <input
          type="range"
          min={0}
          max={65534}
          step={1}
          value={normalizedLow}
          disabled={disabled}
          aria-label="低灰度"
          onChange={(event) => {
            const nextLow = Math.min(
              Number(event.currentTarget.value),
              normalizedHigh - 1,
            );
            onChange(nextLow, normalizedHigh);
          }}
        />
        <input
          type="range"
          min={1}
          max={65535}
          step={1}
          value={normalizedHigh}
          disabled={disabled}
          aria-label="高灰度"
          onChange={(event) => {
            const nextHigh = Math.max(
              Number(event.currentTarget.value),
              normalizedLow + 1,
            );
            onChange(normalizedLow, nextHigh);
          }}
        />
      </div>
      <div className="gray-range-inputs">
        <label>
          <span>低</span>
          <input
            type="number"
            min={0}
            max={65534}
            step={1}
            value={normalizedLow}
            disabled={disabled}
            onChange={(event) =>
              onChange(Number(event.currentTarget.value), normalizedHigh)
            }
          />
        </label>
        <label>
          <span>高</span>
          <input
            type="number"
            min={1}
            max={65535}
            step={1}
            value={normalizedHigh}
            disabled={disabled}
            onChange={(event) =>
              onChange(normalizedLow, Number(event.currentTarget.value))
            }
          />
        </label>
      </div>
    </div>
  );
}

function NumberControl({
  label,
  value,
  min,
  max,
  step,
  disabled,
  onChange,
}: NumberControlProps) {
  return (
    <label className="control-row">
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={Number.isInteger(step) ? Math.round(value) : value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
    </label>
  );
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="metric">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function defaultParamsFor(
  document: VixDocumentMeta | VixFileSummary,
): AdjustmentParams {
  return normalizeParams({
    grayLow: document.min,
    grayHigh: Math.max(document.min + 1, document.max),
    gamma: 1,
    invert: false,
  });
}

function normalizeParams(params: AdjustmentParams): AdjustmentParams {
  const grayLow = clamp(Math.round(params.grayLow), 0, 65534);
  const grayHigh = clamp(Math.round(params.grayHigh), grayLow + 1, 65535);
  return {
    grayLow,
    grayHigh,
    gamma: clamp(Number(params.gamma.toFixed(2)), 0.1, 5),
    invert: params.invert,
  };
}

function adjustToByte(value: number, params: AdjustmentParams) {
  let normalized = clamp(
    (value - params.grayLow) / (params.grayHigh - params.grayLow),
    0,
    1,
  );
  normalized = Math.pow(normalized, 1 / params.gamma);
  if (params.invert) normalized = 1 - normalized;
  return Math.round(clamp(normalized, 0, 1) * 255);
}

function rustParams(params: AdjustmentParams) {
  return {
    grayLow: params.grayLow,
    grayHigh: params.grayHigh,
    gamma: params.gamma,
    invert: params.invert,
  };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function fileNameOf(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

function defaultTargetPath(path: string) {
  const dotIndex = path.toLowerCase().lastIndexOf(".vix");
  if (dotIndex < 0) return `${path}_edited.vix`;
  return `${path.slice(0, dotIndex)}_edited${path.slice(dotIndex)}`;
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export default App;
