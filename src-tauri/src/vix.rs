use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

const HEADER_LEN: usize = 2 + 128 + 77 * 2;
const DEVICE_INFO_OFFSET: usize = 2;
const FILE_INFO_OFFSET: usize = 2 + 128;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VixFileSummary {
    pub path: String,
    pub file_name: String,
    pub valid: bool,
    pub error: Option<String>,
    pub width: usize,
    pub height: usize,
    pub layers: usize,
    pub energy: u16,
    pub view: u16,
    pub file_type: u16,
    pub channels: u8,
    pub min: u16,
    pub max: u16,
    pub mean: f64,
    pub extra_bytes: usize,
    pub file_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VixDocumentMeta {
    pub path: String,
    pub file_name: String,
    pub width: usize,
    pub height: usize,
    pub layers: usize,
    pub energy: u16,
    pub view: u16,
    pub file_type: u16,
    pub channels: u8,
    pub min: u16,
    pub max: u16,
    pub mean: f64,
    pub extra_bytes: usize,
    pub file_size: u64,
    pub pixels: Vec<u16>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdjustmentParams {
    pub gray_low: u16,
    pub gray_high: u16,
    pub gamma: f32,
    pub invert: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFrame {
    pub width: usize,
    pub height: usize,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub source_path: String,
    pub target_path: String,
    pub bytes_written: u64,
    pub changed_pixels: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchApplyResult {
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub current: usize,
    pub total: usize,
    pub file_name: String,
}

#[derive(Debug, Clone)]
struct VixLayout {
    file_type: u16,
    channels: u8,
    energy: u16,
    view: u16,
    rows: usize,
    cols: usize,
    layers: usize,
    data_offset: usize,
    data_len: usize,
    extra_bytes: usize,
}

pub fn scan_vix_dir_with_progress<F>(path: &str, mut on_progress: F) -> Result<Vec<VixFileSummary>, String>
where
    F: FnMut(ScanProgress),
{
    let root = Path::new(path);
    if !root.exists() {
        return Err(format!("目录不存在: {}", path));
    }
    if !root.is_dir() {
        return Err(format!("不是目录: {}", path));
    }

    let mut paths = Vec::new();
    collect_vix_paths(root, &mut paths).map_err(|err| err.to_string())?;
    paths.sort();
    let total = paths.len();
    let mut summaries = Vec::with_capacity(total);

    for (index, path) in paths.into_iter().enumerate() {
        on_progress(ScanProgress {
            current: index + 1,
            total,
            file_name: file_name(&path),
        });

        let summary = match read_document(&path) {
            Ok(doc) => VixFileSummary {
                path: path_to_string(&path),
                file_name: file_name(&path),
                valid: true,
                error: None,
                width: doc.width,
                height: doc.height,
                layers: doc.layers,
                energy: doc.energy,
                view: doc.view,
                file_type: doc.file_type,
                channels: doc.channels,
                min: doc.min,
                max: doc.max,
                mean: doc.mean,
                extra_bytes: doc.extra_bytes,
                file_size: doc.file_size,
            },
            Err(error) => {
                let file_size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or_default();
                VixFileSummary {
                    path: path_to_string(&path),
                    file_name: file_name(&path),
                    valid: false,
                    error: Some(error),
                    width: 0,
                    height: 0,
                    layers: 0,
                    energy: 0,
                    view: 0,
                    file_type: 0,
                    channels: 0,
                    min: 0,
                    max: 0,
                    mean: 0.0,
                    extra_bytes: 0,
                    file_size,
                }
            }
        };
        summaries.push(summary);
    }

    Ok(summaries)
}

pub fn load_vix(path: &str) -> Result<VixDocumentMeta, String> {
    read_document(Path::new(path))
}

pub fn render_preview(path: &str, layer: usize, params: AdjustmentParams) -> Result<PreviewFrame, String> {
    if layer != 0 {
        return Err("首版只支持第 1 层预览".to_string());
    }
    validate_params(params)?;

    let doc = read_document(Path::new(path))?;
    let mut rgba = Vec::with_capacity(doc.pixels.len() * 4);
    for value in doc.pixels {
        let gray = adjust_to_u8(value, params);
        rgba.extend_from_slice(&[gray, gray, gray, 255]);
    }

    Ok(PreviewFrame {
        width: doc.width,
        height: doc.height,
        rgba,
    })
}

pub fn save_vix_as(
    source_path: &str,
    target_path: &str,
    layer_policy: &str,
    params: AdjustmentParams,
) -> Result<SaveResult, String> {
    if layer_policy != "all" {
        return Err("首版保存仅支持写回全部图像数据".to_string());
    }
    validate_params(params)?;

    let source = Path::new(source_path);
    let mut bytes = fs::read(source).map_err(|err| format!("读取失败: {err}"))?;
    let layout = parse_layout(&bytes)?;
    if layout.file_type != 65535 {
        return Err("首版只支持标准 VIX 文件类型 65535".to_string());
    }

    let mut changed_pixels = 0usize;
    let data_end = layout.data_offset + layout.data_len;
    for chunk in bytes[layout.data_offset..data_end].chunks_exact_mut(2) {
        let original = u16::from_le_bytes([chunk[0], chunk[1]]);
        let adjusted = adjust_to_u16(original, params);
        if adjusted != original {
            changed_pixels += 1;
        }
        let adjusted_bytes = adjusted.to_le_bytes();
        chunk[0] = adjusted_bytes[0];
        chunk[1] = adjusted_bytes[1];
    }

    let target = Path::new(target_path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建输出目录失败: {err}"))?;
    }
    fs::write(target, &bytes).map_err(|err| format!("保存失败: {err}"))?;

    Ok(SaveResult {
        source_path: path_to_string(source),
        target_path: path_to_string(target),
        bytes_written: bytes.len() as u64,
        changed_pixels,
    })
}

pub fn apply_params(paths: Vec<String>, _params: AdjustmentParams) -> Result<BatchApplyResult, String> {
    Ok(BatchApplyResult { count: paths.len() })
}

fn read_document(path: &Path) -> Result<VixDocumentMeta, String> {
    let bytes = fs::read(path).map_err(|err| format!("读取失败: {err}"))?;
    let layout = parse_layout(&bytes)?;
    if layout.file_type != 65535 {
        return Err("首版只支持标准 VIX 文件类型 65535".to_string());
    }

    let values = read_data_values(&bytes, &layout);
    let pixels = to_row_major(&values, layout.rows, layout.cols);
    let (min, max, mean) = stats(&pixels);

    Ok(VixDocumentMeta {
        path: path_to_string(path),
        file_name: file_name(path),
        width: layout.cols,
        height: layout.rows,
        layers: layout.layers,
        energy: layout.energy,
        view: layout.view,
        file_type: layout.file_type,
        channels: layout.channels,
        min,
        max,
        mean,
        extra_bytes: layout.extra_bytes,
        file_size: bytes.len() as u64,
        pixels,
    })
}

fn parse_layout(bytes: &[u8]) -> Result<VixLayout, String> {
    if bytes.len() < HEADER_LEN {
        return Err(format!("文件太小，无法读取 VIX 头: {} bytes", bytes.len()));
    }

    let file_type = read_u16(bytes, 0)?;
    let channels = bytes[DEVICE_INFO_OFFSET + 63];
    let file_info = read_file_info(bytes)?;
    let energy = file_info[2];
    let view = file_info[3];
    let cols = file_info[76] as usize;
    let pixel_width = file_info[0] as usize;
    let pixel_height = file_info[1] as usize;

    if cols == 0 || pixel_width == 0 || pixel_height == 0 || energy == 0 {
        return Err("VIX 图像头尺寸无效".to_string());
    }

    let base_pixels = pixel_width
        .checked_mul(pixel_height)
        .ok_or_else(|| "图像尺寸溢出".to_string())?;
    let rows = if channels == 1 || channels == 32 {
        base_pixels
            .checked_mul(energy as usize)
            .ok_or_else(|| "图像行数溢出".to_string())?
    } else {
        if channels == 0 {
            return Err("通道数为 0".to_string());
        }
        base_pixels
            .checked_div(channels as usize)
            .ok_or_else(|| "通道数无法整除图像尺寸".to_string())?
            .checked_mul(energy as usize)
            .ok_or_else(|| "图像行数溢出".to_string())?
    };

    let data_values = rows
        .checked_mul(cols)
        .ok_or_else(|| "图像数据长度溢出".to_string())?;
    let data_len = data_values
        .checked_mul(2)
        .ok_or_else(|| "图像数据字节长度溢出".to_string())?;
    let data_end = HEADER_LEN
        .checked_add(data_len)
        .ok_or_else(|| "图像数据结束位置溢出".to_string())?;
    if bytes.len() < data_end {
        return Err(format!(
            "图像数据不完整，需要 {} bytes，实际 {} bytes",
            data_end,
            bytes.len()
        ));
    }

    let layers = if energy == 1 && view == 2 {
        2
    } else if energy > 1 {
        energy as usize
    } else {
        1
    };

    Ok(VixLayout {
        file_type,
        channels,
        energy,
        view,
        rows,
        cols,
        layers,
        data_offset: HEADER_LEN,
        data_len,
        extra_bytes: bytes.len() - data_end,
    })
}

fn read_file_info(bytes: &[u8]) -> Result<[u16; 77], String> {
    let mut file_info = [0u16; 77];
    for (index, item) in file_info.iter_mut().enumerate() {
        *item = read_u16(bytes, FILE_INFO_OFFSET + index * 2)?;
    }
    Ok(file_info)
}

fn read_u16(bytes: &[u8], offset: usize) -> Result<u16, String> {
    let pair = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| format!("读取 uint16 越界: offset {offset}"))?;
    Ok(u16::from_le_bytes([pair[0], pair[1]]))
}

fn read_data_values(bytes: &[u8], layout: &VixLayout) -> Vec<u16> {
    bytes[layout.data_offset..layout.data_offset + layout.data_len]
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect()
}

fn to_row_major(values: &[u16], rows: usize, cols: usize) -> Vec<u16> {
    let mut pixels = vec![0u16; values.len()];
    for col in 0..cols {
        for row in 0..rows {
            pixels[row * cols + col] = values[col * rows + row];
        }
    }
    pixels
}

fn stats(values: &[u16]) -> (u16, u16, f64) {
    if values.is_empty() {
        return (0, 0, 0.0);
    }

    let mut min = u16::MAX;
    let mut max = u16::MIN;
    let mut sum = 0f64;
    for &value in values {
        min = min.min(value);
        max = max.max(value);
        sum += value as f64;
    }
    (min, max, sum / values.len() as f64)
}

fn validate_params(params: AdjustmentParams) -> Result<(), String> {
    if params.gray_high <= params.gray_low {
        return Err("高灰度必须大于低灰度".to_string());
    }
    if !params.gamma.is_finite() || params.gamma <= 0.0 {
        return Err("Gamma 必须大于 0".to_string());
    }
    Ok(())
}

fn adjust_to_u8(value: u16, params: AdjustmentParams) -> u8 {
    (adjust_unit(value, params) * 255.0).round().clamp(0.0, 255.0) as u8
}

fn adjust_to_u16(value: u16, params: AdjustmentParams) -> u16 {
    (adjust_unit(value, params) * 65535.0)
        .round()
        .clamp(0.0, 65535.0) as u16
}

fn adjust_unit(value: u16, params: AdjustmentParams) -> f32 {
    if params.gray_low == 0 && params.gray_high == u16::MAX && (params.gamma - 1.0).abs() < f32::EPSILON && !params.invert {
        return value as f32 / 65535.0;
    }

    let low = params.gray_low as f32;
    let high = params.gray_high as f32;
    let mut normalized = ((value as f32 - low) / (high - low)).clamp(0.0, 1.0);
    normalized = normalized.powf(1.0 / params.gamma);
    if params.invert {
        1.0 - normalized
    } else {
        normalized
    }
}

fn collect_vix_paths(root: &Path, paths: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_vix_paths(&path, paths)?;
        } else if path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("vix"))
        {
            paths.push(path);
        }
    }
    Ok(())
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_string()
}

fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local_sample_file() -> Option<PathBuf> {
        let root = Path::new("../../..");
        let mut paths = Vec::new();
        collect_vix_paths(root, &mut paths).ok()?;
        paths.sort();
        paths.into_iter().next()
    }

    #[test]
    fn identity_adjustment_keeps_values() {
        let params = AdjustmentParams {
            gray_low: 0,
            gray_high: 65535,
            gamma: 1.0,
            invert: false,
        };

        for value in [0, 1, 128, 1024, 32768, 65535] {
            assert_eq!(adjust_to_u16(value, params), value);
        }
    }

    #[test]
    fn identity_save_keeps_file_bytes_when_sample_available() {
        let Some(source) = local_sample_file() else {
            return;
        };
        let target = std::env::temp_dir().join("vix_editor_identity_test.vix");
        let _ = fs::remove_file(&target);

        let params = AdjustmentParams {
            gray_low: 0,
            gray_high: 65535,
            gamma: 1.0,
            invert: false,
        };
        save_vix_as(
            &path_to_string(&source),
            &path_to_string(&target),
            "all",
            params,
        )
        .expect("identity save");

        let source_bytes = fs::read(&source).expect("read source");
        let target_bytes = fs::read(&target).expect("read target");
        assert_eq!(source_bytes, target_bytes);

        let _ = fs::remove_file(&target);
    }

    #[test]
    fn adjusted_save_keeps_header_suffix_and_size_when_sample_available() {
        let Some(source) = local_sample_file() else {
            return;
        };
        let target = std::env::temp_dir().join("vix_editor_adjusted_test.vix");
        let _ = fs::remove_file(&target);

        let params = AdjustmentParams {
            gray_low: 1200,
            gray_high: 3800,
            gamma: 1.25,
            invert: false,
        };
        let result = save_vix_as(
            &path_to_string(&source),
            &path_to_string(&target),
            "all",
            params,
        )
        .expect("adjusted save");

        let source_bytes = fs::read(&source).expect("read source");
        let target_bytes = fs::read(&target).expect("read target");
        let layout = parse_layout(&source_bytes).expect("parse source");
        let data_end = layout.data_offset + layout.data_len;

        assert_eq!(source_bytes.len(), target_bytes.len());
        assert_eq!(&source_bytes[..layout.data_offset], &target_bytes[..layout.data_offset]);
        assert_eq!(&source_bytes[data_end..], &target_bytes[data_end..]);
        assert_ne!(
            &source_bytes[layout.data_offset..data_end],
            &target_bytes[layout.data_offset..data_end]
        );
        assert!(result.changed_pixels > 0);

        let _ = fs::remove_file(&target);
    }

    #[test]
    fn scans_local_sample_files_when_available() {
        let root = Path::new("../../..");
        if !root.exists() {
            return;
        }

        let mut paths = Vec::new();
        collect_vix_paths(root, &mut paths).expect("collect sample vix paths");
        if paths.is_empty() {
            return;
        }

        let mut suffixes = Vec::new();
        for path in paths {
            let bytes = fs::read(&path).expect("read sample vix");
            let layout = parse_layout(&bytes).expect("parse sample layout");
            assert_eq!(layout.file_type, 65535);
            assert!(layout.rows > 0);
            assert!(layout.cols > 0);
            suffixes.push(layout.extra_bytes);
        }

        suffixes.sort_unstable();
        suffixes.dedup();
        assert!(!suffixes.is_empty());
    }
}
