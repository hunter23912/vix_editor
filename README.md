# VIX Viewer

面向公司 `.vix` 图像数据的桌面查看与灰度编辑工具，用于替代原有查看器中不便于批量预览、快速调参和保存的工作流。

## 功能概览

- 选择目录后批量扫描 `.vix` 文件，显示总数、当前序号、选中数量和扫描进度。
- 左侧文件列表支持批量勾选、快速切换，展示尺寸和灰度范围。
- 中央 Canvas 实时预览，支持缩放、适配窗口和平移查看。
- 右侧支持灰度范围、Gamma、反相调整，并显示直方图和基础统计信息。
- 支持将当前参数应用到全部文件。
- 支持覆盖保存选中文件，或将已调整文件另存为同目录 `_edited.vix`。

## 技术架构

- **桌面框架**：Tauri 2，提供 Windows 桌面窗口、系统目录选择器、事件通知和前后端通信。
- **前端**：React + TypeScript + Canvas。前端持有当前图像的 `uint16` 像素数据，本地实时完成灰度/Gamma 预览，保证滑块调整流畅。
- **后端**：Rust。负责 `.vix` 二进制解析、目录扫描、扫描进度推送、元信息统计、灰度变换和文件写回。
- **通信方式**：前端通过 Tauri `invoke` 调用 Rust 命令；扫描进度通过 Tauri event 推送。

## VIX 处理策略

- 当前主要支持标准 `nFileType == 65535` 的 `.vix` 文件。
- 读取时按小端 `uint16` 解析图像数据，并按 MATLAB 列优先顺序转换为前端可显示的行优先像素。
- 写回时保留原始文件头、设备信息、`file_info` 和尾部附加数据，只替换图像数据区。
- 灰度变换公式：

```text
normalized = clamp((value - grayLow) / (grayHigh - grayLow), 0, 1)
adjusted = normalized ^ (1 / gamma)
output = adjusted * 65535
```

## 保存行为

- **保存选中**：直接覆盖勾选的原始 `.vix` 文件。
- **另存为**：将已调整文件保存为同目录下的 `_edited.vix` 副本。
- 覆盖保存会改变原始图像数据，请在生产数据上使用前确认备份策略。

## 开发命令

```powershell
pnpm install
pnpm build
pnpm tauri dev
```

## 验证

```powershell
pnpm build
cd src-tauri
cargo test
```

Rust 测试覆盖了 VIX 扫描、identity 保存不改变文件字节、调整保存保持头部/尾部不变等关键行为。
