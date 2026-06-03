mod vix;

use tauri::Emitter;
use vix::{AdjustmentParams, BatchApplyResult, PreviewFrame, SaveResult, VixDocumentMeta, VixFileSummary};

#[tauri::command]
fn scan_vix_dir(window: tauri::Window, path: &str) -> Result<Vec<VixFileSummary>, String> {
    vix::scan_vix_dir_with_progress(path, |progress| {
        let _ = window.emit("scan-progress", progress);
    })
}

#[tauri::command]
fn load_vix(path: &str) -> Result<VixDocumentMeta, String> {
    vix::load_vix(path)
}

#[tauri::command]
fn render_preview(path: &str, layer: usize, params: AdjustmentParams) -> Result<PreviewFrame, String> {
    vix::render_preview(path, layer, params)
}

#[tauri::command]
fn save_vix_as(
    source_path: &str,
    target_path: &str,
    layer_policy: &str,
    params: AdjustmentParams,
) -> Result<SaveResult, String> {
    vix::save_vix_as(source_path, target_path, layer_policy, params)
}

#[tauri::command]
fn apply_params(paths: Vec<String>, params: AdjustmentParams) -> Result<BatchApplyResult, String> {
    vix::apply_params(paths, params)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            scan_vix_dir,
            load_vix,
            render_preview,
            save_vix_as,
            apply_params
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
