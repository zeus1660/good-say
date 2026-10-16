//! Model catalog loaded from JSON configuration
//!
//! Provides model metadata including benchmark scores from `catalog.json`.
//! Scores are stored as 0-100 and converted to 0.0-1.0 for UI display.
//!
//! 十九测：支持「远程清单拉取 + 内置合并」
//! - 启动时异步拉取 `GET {base}/api/models/`
//! - base 优先读环境变量 `VOCONLY_UPDATE_URL`，未设置则回退 `https://www.good-say.com`
//! - 远程条目按 id 覆盖内置；远程缺失字段用内置同 id 兜底；网络失败静默回退内置

use crate::backends::BackendType;
use crate::presets::{DownloadSourceInfo, ModelPreset, SourceLink};
use log::{info, warn};
use once_cell::sync::Lazy;
use serde::Deserialize;
use std::sync::Mutex;

/// 远程清单默认地址（未设置 `VOCONLY_UPDATE_URL` 时的回退）
const DEFAULT_CATALOG_BASE_URL: &str = "https://www.good-say.com";
/// 远程清单地址环境变量
const CATALOG_ENV_VAR: &str = "VOCONLY_UPDATE_URL";
/// 远程拉取超时（秒）
const CATALOG_TIMEOUT_SECS: u64 = 15;
/// 远程拉取自定义 UA
const CATALOG_USER_AGENT: &str = "GoodSay-Catalog";

/// Root catalog structure
#[derive(Deserialize)]
struct CatalogRoot {
    models: Vec<CatalogModel>,
}

/// Single model entry in the catalog
#[derive(Deserialize, Debug, Clone)]
pub struct CatalogModel {
    pub id: String,
    pub name: String,
    pub architecture: Option<String>,
    pub backend: Option<String>, // Backend type: TranscribeCpp
    pub languages: Vec<String>,
    pub capabilities: CatalogCapabilities,
    /// Speed score (0-100, higher = faster)
    pub speed_score: Option<u32>,
    /// Accuracy score (0-100, higher = more accurate)
    pub accuracy_score: Option<u32>,
    pub description: Option<String>,
    pub size: Option<String>,
    pub download_urls: Option<Vec<DownloadSource>>,
    /// Original model source links (homepage)
    pub sources: Option<Vec<SourceLink>>,
    pub files: Option<Vec<CatalogFile>>, // GGUF multi-quantization variants
    pub default_quant: Option<String>,   // Default quantization version
}

/// Model capabilities
#[derive(Deserialize, Debug, Clone)]
pub struct CatalogCapabilities {
    pub streaming: bool,
    pub translate: bool,
    pub lang_detect: bool,
}

/// Download source for model downloads
#[derive(Deserialize, Debug, Clone)]
pub struct DownloadSource {
    pub name: String,
    pub url: String,
    pub is_china_accessible: bool,
    pub priority: u8,
}

/// GGUF file variant (for multi-quantization support)
#[derive(Deserialize, Debug, Clone)]
pub struct CatalogFile {
    pub filename: String,
    pub quant: String,
    pub size_bytes: u64,
}

/// Quantization variant information for UI display
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuantVariant {
    pub quant: String,
    pub filename: String,
    pub size_bytes: u64,
    pub is_recommended: bool,
}

impl CatalogModel {
    /// Get all quantization variants for this model
    /// Returns a list of (quant, filename, size_bytes) tuples
    pub fn get_quant_variants(&self) -> Vec<QuantVariant> {
        self.files
            .as_ref()
            .map(|files| {
                files
                    .iter()
                    .map(|f| QuantVariant {
                        quant: f.quant.clone(),
                        filename: f.filename.clone(),
                        size_bytes: f.size_bytes,
                        is_recommended: self.default_quant.as_ref() == Some(&f.quant),
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Parse backend type from catalog model
    fn parse_backend(&self) -> BackendType {
        match self.backend.as_deref() {
            Some("TranscribeCpp") | None => BackendType::TranscribeCpp,
            _ => BackendType::TranscribeCpp,
        }
    }

    /// Get original model source links (homepage)
    pub fn source_links(&self) -> Vec<SourceLink> {
        self.sources.clone().unwrap_or_default()
    }

    /// Create a single ModelPreset from CatalogModel
    ///
    /// For GGUF models (with files):
    /// - Uses `default_quant` to select the file variant
    /// - Sets `filename` and `quant` fields
    /// - Falls back to Q5_K_M if no default specified
    pub fn to_preset(&self) -> ModelPreset {
        let backend = self.parse_backend();

        // Handle GGUF models with multiple quantization variants
        if let Some(files) = &self.files {
            // Determine default quantization (Q5_K_M if not specified)
            let default_quant = self
                .default_quant
                .as_ref()
                .unwrap_or(&"Q5_K_M".to_string())
                .clone();

            // Find the file info for default quantization
            let file_info = files.iter().find(|f| f.quant == default_quant);

            if let Some(f) = file_info {
                // Build complete download URLs with filename
                let download_urls = self
                    .download_urls
                    .as_ref()
                    .map(|urls| {
                        urls.iter()
                            .map(|u| DownloadSourceInfo {
                                name: u.name.clone(),
                                url: format!(
                                    "{}/{}",
                                    u.url.trim_end_matches('/'),
                                    f.filename
                                ),
                                is_china_accessible: u.is_china_accessible,
                                priority: u.priority,
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                let mut preset = ModelPreset::asr_preset_with_filename(
                    self.id.clone(),
                    self.name.clone(),
                    format!("{}MB", f.size_bytes / 1024 / 1024),
                    backend,
                    download_urls,
                    self.languages.clone(),
                    self.description.clone(),
                    Some(self.capabilities.lang_detect),
                    Some(self.capabilities.streaming),
                    Some(self.capabilities.translate),
                    self.accuracy_score.map(|a| a as f32 / 100.0),
                    self.speed_score.map(|s| s as f32 / 100.0),
                    None, // path will be set by scanner
                    f.filename.clone(),
                    f.quant.clone(),
                );
                preset.source_urls = self.source_links();
                return preset;
            }

            // If default_quant not found in files, use the first file
            if let Some(f) = files.first() {
                let download_urls = self
                    .download_urls
                    .as_ref()
                    .map(|urls| {
                        urls.iter()
                            .map(|u| DownloadSourceInfo {
                                name: u.name.clone(),
                                url: format!(
                                    "{}/{}",
                                    u.url.trim_end_matches('/'),
                                    f.filename
                                ),
                                is_china_accessible: u.is_china_accessible,
                                priority: u.priority,
                            })
                            .collect()
                    })
                    .unwrap_or_default();

                let mut preset = ModelPreset::asr_preset_with_filename(
                    self.id.clone(),
                    self.name.clone(),
                    format!("{}MB", f.size_bytes / 1024 / 1024),
                    backend,
                    download_urls,
                    self.languages.clone(),
                    self.description.clone(),
                    Some(self.capabilities.lang_detect),
                    Some(self.capabilities.streaming),
                    Some(self.capabilities.translate),
                    self.accuracy_score.map(|a| a as f32 / 100.0),
                    self.speed_score.map(|s| s as f32 / 100.0),
                    None,
                    f.filename.clone(),
                    f.quant.clone(),
                );
                preset.source_urls = self.source_links();
                return preset;
            }
        }

        // Models without files
        let mut preset = ModelPreset::asr_preset(
            self.id.clone(),
            self.name.clone(),
            self.size.clone().unwrap_or_else(|| "未知大小".to_string()),
            backend,
            self.download_urls
                .as_ref()
                .map(|urls| {
                    urls.iter()
                        .map(|u| DownloadSourceInfo {
                            name: u.name.clone(),
                            url: u.url.clone(),
                            is_china_accessible: u.is_china_accessible,
                            priority: u.priority,
                        })
                        .collect()
                })
                .unwrap_or_default(),
            self.languages.clone(),
            self.description.clone(),
            Some(self.capabilities.lang_detect),
            Some(self.capabilities.streaming),
            Some(self.capabilities.translate),
            self.accuracy_score.map(|a| a as f32 / 100.0),
            self.speed_score.map(|s| s as f32 / 100.0),
        );
        preset.source_urls = self.source_links();
        preset
    }

    /// Get all quantization variant presets (deprecated)
    ///
    /// This method is kept for backward compatibility but now returns
    /// only the default preset (using default_quant).
    #[deprecated(note = "Use to_preset() instead. Multiple presets are no longer supported.")]
    pub fn to_presets(&self) -> Vec<ModelPreset> {
        vec![self.to_preset()]
    }
}

/// Global catalog instance (loaded once at startup)
///
/// 内置兜底目录：远程清单拉取失败或尚未完成时使用。
pub static CATALOG: Lazy<Vec<CatalogModel>> = Lazy::new(|| {
    let root: CatalogRoot = serde_json::from_str(include_str!("catalog.json"))
        .expect("catalog.json should be valid JSON");
    root.models
});

/// 远程清单覆盖层（启动时异步刷新；拉取失败保持 `None` 即纯内置）
static REMOTE_OVERLAY: Lazy<Mutex<Option<Vec<CatalogModel>>>> =
    Lazy::new(|| Mutex::new(None));

/// 获取当前生效的目录（远程覆盖 + 内置兜底）
pub fn merged_catalog() -> Vec<CatalogModel> {
    let overlay = REMOTE_OVERLAY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    overlay
        .clone()
        .unwrap_or_else(|| CATALOG.iter().cloned().collect())
}

/// Find a model by ID (case-insensitive match)
///
/// Note: Uses case-insensitive matching because `get_base_model_id` returns
/// lowercase IDs, but catalog.json preserves original case (e.g., "Qwen3-ASR-1.7B").
/// 十九测：从「远程覆盖 + 内置兜底」的合并目录中查找。
pub fn find_model(id: &str) -> Option<CatalogModel> {
    let id_lower = id.to_lowercase();
    merged_catalog()
        .into_iter()
        .find(|m| m.id.to_lowercase() == id_lower)
}

// ===== 远程清单拉取与合并（十九测） =====

/// 远程清单响应（服务端契约：`{maxItems, items}`）
///
/// 兼容两种字段风格：
/// - 服务端 camelCase：`downloadUrl` / `fileSize` / `quantization` / `sceneTag`
/// - 任务契约 snake_case：`download_urls` / `size` / `quant` / `streaming`
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteCatalogResponse {
    #[serde(default)]
    max_items: Option<usize>,
    #[serde(default)]
    items: Vec<RemoteModelItem>,
}

/// 远程清单条目
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteModelItem {
    id: String,
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    source: Option<String>,
    /// 服务端形式：`downloadUrl`（单个下载地址）
    #[serde(default)]
    download_url: Option<String>,
    /// 契约形式：`download_urls`（下载源数组）
    #[serde(default, alias = "download_urls")]
    download_urls: Option<Vec<RemoteDownloadSource>>,
    /// 服务端形式：`fileSize`（字符串，如 "0.6B" / "123MB"）
    #[serde(default, alias = "size")]
    file_size: Option<String>,
    /// 服务端形式：`quantization`
    #[serde(default, alias = "quant")]
    quantization: Option<String>,
    /// 服务端形式：`sceneTag`（streaming / non-streaming）
    #[serde(default, alias = "streaming")]
    scene_tag: Option<String>,
    /// 契约形式：`streaming`（布尔）
    #[serde(default)]
    streaming: Option<bool>,
    #[serde(default)]
    languages: Vec<String>,
    #[serde(default)]
    accuracy_score: Option<u32>,
    #[serde(default)]
    speed_score: Option<u32>,
    /// 服务端形式：`variants`（全量化版本数组）
    #[serde(default)]
    variants: Option<Vec<RemoteQuantVariant>>,
}

/// 远程量化版本条目（服务端 variants 数组元素）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteQuantVariant {
    #[serde(default)]
    quantization: String,
    #[serde(default)]
    filename: String,
    #[serde(default)]
    size_bytes: u64,
    #[serde(default)]
    is_recommended: bool,
}

/// 远程下载源条目（契约形式）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteDownloadSource {
    name: String,
    url: String,
    #[serde(default)]
    is_china_accessible: bool,
    #[serde(default)]
    priority: u8,
}

/// 将远程条目映射为 `CatalogModel`，缺失字段用内置同 id 兜底
fn remote_to_catalog_model(item: RemoteModelItem, builtin: Option<&CatalogModel>) -> CatalogModel {
    // streaming 判定：scene_tag 优先，其次 streaming 布尔，最后内置兜底
    let streaming = match (&item.scene_tag, item.streaming) {
        (Some(tag), _) => tag.eq_ignore_ascii_case("streaming"),
        (None, Some(s)) => s,
        (None, None) => builtin.map(|b| b.capabilities.streaming).unwrap_or(false),
    };
    let translate = builtin.map(|b| b.capabilities.translate).unwrap_or(false);
    let lang_detect = builtin.map(|b| b.capabilities.lang_detect).unwrap_or(false);

    // 下载源：优先 download_urls 数组，其次单一下载地址
    let mut download_sources: Vec<DownloadSource> = Vec::new();
    if let Some(urls) = &item.download_urls {
        download_sources = urls
            .iter()
            .filter(|u| !u.url.trim().is_empty())
            .map(|u| DownloadSource {
                name: u.name.clone(),
                url: u.url.clone(),
                is_china_accessible: u.is_china_accessible,
                priority: u.priority,
            })
            .collect();
    }
    if download_sources.is_empty() {
        if let Some(url) = &item.download_url {
            if !url.trim().is_empty() {
                download_sources.push(DownloadSource {
                    name: item
                        .source
                        .clone()
                        .unwrap_or_else(|| "ModelScope".to_string()),
                    url: url.clone(),
                    is_china_accessible: true,
                    priority: 0,
                });
            }
        }
    }

    // 量化变体：优先远程 variants（全量化版本），其次内置 files，最后按 quantization 构造单变体
    let files = item
        .variants
        .as_ref()
        .filter(|vs| !vs.is_empty())
        .map(|vs| {
            vs.iter()
                .filter(|v| !v.filename.trim().is_empty())
                .map(|v| CatalogFile {
                    filename: v.filename.clone(),
                    quant: v.quantization.clone(),
                    size_bytes: v.size_bytes,
                })
                .collect::<Vec<_>>()
        })
        .filter(|files| !files.is_empty())
        .or_else(|| builtin.and_then(|b| b.files.clone()))
        .or_else(|| {
            item.quantization.as_ref().map(|quant| {
                let filename = item
                    .download_url
                    .as_ref()
                    .and_then(|u| u.rsplit('/').next().filter(|s| !s.is_empty()))
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| {
                        format!("{}-{}.gguf", item.id.to_lowercase(), quant.to_lowercase())
                    });
                vec![CatalogFile {
                    filename: filename.to_string(),
                    quant: quant.clone(),
                    size_bytes: item
                        .file_size
                        .as_deref()
                        .and_then(parse_size_to_bytes)
                        .unwrap_or(0),
                }]
            })
        });

    // 推荐量化：优先服务端 quantization，其次 variants 中 is_recommended，再内置兜底
    let default_quant = item
        .quantization
        .clone()
        .or_else(|| {
            item.variants
                .as_ref()
                .and_then(|vs| vs.iter().find(|v| v.is_recommended))
                .map(|v| v.quantization.clone())
        })
        .or_else(|| builtin.and_then(|b| b.default_quant.clone()));

    CatalogModel {
        id: item.id,
        name: item.name,
        architecture: builtin.and_then(|b| b.architecture.clone()),
        backend: builtin.and_then(|b| b.backend.clone()),
        languages: if item.languages.is_empty() {
            builtin.map(|b| b.languages.clone()).unwrap_or_default()
        } else {
            item.languages
        },
        capabilities: CatalogCapabilities {
            streaming,
            translate,
            lang_detect,
        },
        speed_score: item
            .speed_score
            .or_else(|| builtin.and_then(|b| b.speed_score)),
        accuracy_score: item
            .accuracy_score
            .or_else(|| builtin.and_then(|b| b.accuracy_score)),
        description: item
            .description
            .or_else(|| builtin.and_then(|b| b.description.clone())),
        size: item
            .file_size
            .clone()
            .or_else(|| builtin.and_then(|b| b.size.clone())),
        download_urls: if download_sources.is_empty() {
            builtin.and_then(|b| b.download_urls.clone())
        } else {
            Some(download_sources)
        },
        sources: builtin.and_then(|b| b.sources.clone()),
        files,
        default_quant,
    }
}

/// 合并远程清单与内置目录（远程按 id 覆盖，内置兜底）
fn merge_catalogs(remote_items: Vec<RemoteModelItem>) -> Vec<CatalogModel> {
    let builtin = CATALOG.iter().cloned().collect::<Vec<_>>();

    // 远程条目映射（字段缺失用内置同 id 兜底）
    let mut remote_models: Vec<CatalogModel> = Vec::new();
    let mut remote_ids: Vec<String> = Vec::new();
    for item in remote_items {
        let builtin_match = builtin.iter().find(|b| b.id.eq_ignore_ascii_case(&item.id));
        // 跳过完全无下载信息的远程条目（无法展示也无法下载）
        if builtin_match.is_none()
            && item.download_url.is_none()
            && item.download_urls.is_none()
        {
            warn!(
                "[Catalog] Skipping remote model '{}' without download info",
                item.id
            );
            continue;
        }
        remote_ids.push(item.id.to_lowercase());
        remote_models.push(remote_to_catalog_model(item, builtin_match));
    }

    // 内置中未被远程覆盖的保留
    let mut merged: Vec<CatalogModel> = Vec::with_capacity(builtin.len() + remote_models.len());
    for b in &builtin {
        if !remote_ids.contains(&b.id.to_lowercase()) {
            merged.push(b.clone());
        }
    }
    merged.extend(remote_models);
    merged
}

/// 解析大小字符串（如 "0.6B" / "123MB" / "1073741824"）为字节数
fn parse_size_to_bytes(s: &str) -> Option<u64> {
    let s = s.trim().to_uppercase();
    if let Some(stripped) = s.strip_suffix("GB") {
        let n: f64 = stripped.trim().parse().ok()?;
        return Some((n * 1024.0 * 1024.0 * 1024.0) as u64);
    }
    if let Some(stripped) = s.strip_suffix("MB") {
        let n: f64 = stripped.trim().parse().ok()?;
        return Some((n * 1024.0 * 1024.0) as u64);
    }
    if let Some(stripped) = s.strip_suffix("B") {
        let n: f64 = stripped.trim().parse().ok()?;
        return Some(n as u64);
    }
    s.parse().ok()
}

/// 从远程拉取模型清单并合并到内置目录（十九测）
///
/// - 地址优先读环境变量 `VOCONLY_UPDATE_URL`，未设置则回退 `https://www.good-say.com`
/// - 约 15s 超时 + 自定义 UA（复用 updater.rs 的 reqwest 模式）
/// - 远程按 id 覆盖内置；远程缺失字段用内置兜底；网络失败静默回退内置
pub async fn refresh_catalog_from_remote() {
    let base = std::env::var(CATALOG_ENV_VAR)
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .unwrap_or_else(|_| DEFAULT_CATALOG_BASE_URL.to_string());
    let url = format!("{}/api/models/", base);

    info!("[Catalog] Refreshing remote catalog from: {}", url);

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(CATALOG_TIMEOUT_SECS))
        .user_agent(CATALOG_USER_AGENT)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            warn!("[Catalog] Failed to create HTTP client, fallback to builtin: {}", e);
            return;
        }
    };

    let response = match client.get(&url).send().await {
        Ok(r) => r,
        Err(e) => {
            warn!("[Catalog] Remote catalog request failed, fallback to builtin: {}", e);
            return;
        }
    };

    if !response.status().is_success() {
        warn!(
            "[Catalog] Remote catalog HTTP {}, fallback to builtin",
            response.status()
        );
        return;
    }

    let parsed: RemoteCatalogResponse = match response.json().await {
        Ok(p) => p,
        Err(e) => {
            warn!("[Catalog] Failed to parse remote catalog, fallback to builtin: {}", e);
            return;
        }
    };

    // maxItems 截断（服务端声明的条数上限）
    let mut items = parsed.items;
    if let Some(max) = parsed.max_items {
        if items.len() > max {
            items.truncate(max);
        }
    }

    if items.is_empty() {
        warn!("[Catalog] Remote catalog returned empty items, fallback to builtin");
        return;
    }

    let merged = merge_catalogs(items);
    info!(
        "[Catalog] Remote catalog merged: {} models (builtin {} + remote overlays)",
        merged.len(),
        CATALOG.len()
    );

    if let Ok(mut overlay) = REMOTE_OVERLAY.lock() {
        *overlay = Some(merged);
        info!("[Catalog] Remote catalog overlay applied");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_merge_overrides_builtin_and_keeps_builtin_fallback() {
        // 远程覆盖同 id（Qwen3-ASR-1.7B）
        let remote = vec![RemoteModelItem {
            id: "Qwen3-ASR-1.7B".to_string(),
            name: "Qwen3-ASR-1.7B (remote)".to_string(),
            description: None,
            source: Some("ModelScope".to_string()),
            download_url: Some("https://example.com/qwen.gguf".to_string()),
            download_urls: None,
            file_size: Some("123MB".to_string()),
            quantization: Some("Q8_0".to_string()),
            scene_tag: Some("streaming".to_string()),
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: None,
        }];
        let merged = merge_catalogs(remote);

        // 远程同 id 覆盖内置（名称来自远程）
        let qwen = merged
            .iter()
            .find(|m| m.id.eq_ignore_ascii_case("qwen3-asr-1.7b"))
            .expect("remote model should be merged");
        assert_eq!(qwen.name, "Qwen3-ASR-1.7B (remote)");
        assert!(qwen.capabilities.streaming, "sceneTag=streaming 应推导为流式");
        // 远程未提供 files 时，字段级兜底内置 files（量化变体不丢失）
        assert!(
            qwen.files.as_ref().is_some_and(|f| !f.is_empty()),
            "builtin files should be kept as fallback"
        );

        // 内置兜底：未被覆盖的内置模型全部保留
        for builtin_id in ["parakeet-tdt-0.6b-v3", "whisper-large-v3-turbo"] {
            assert!(
                merged.iter().any(|m| m.id.eq_ignore_ascii_case(builtin_id)),
                "builtin model '{}' should be kept as fallback",
                builtin_id
            );
        }
    }

    #[test]
    fn remote_new_model_builds_quant_variant_and_parses_size() {
        // 全新远程模型（内置无此 id）：按 quantization/file_size 构造单量化变体
        let remote = vec![RemoteModelItem {
            id: "brand-new-remote-0.6b".to_string(),
            name: "Brand New Remote".to_string(),
            description: Some("remote desc".to_string()),
            source: Some("ModelScope".to_string()),
            download_url: Some("https://example.com/brand-new-remote-0.6b-q4_0.gguf".to_string()),
            download_urls: None,
            file_size: Some("123MB".to_string()),
            quantization: Some("Q4_0".to_string()),
            scene_tag: Some("non-streaming".to_string()),
            streaming: None,
            languages: vec!["zh".to_string(), "en".to_string()],
            accuracy_score: Some(80),
            speed_score: Some(90),
            variants: None,
        }];
        let merged = merge_catalogs(remote);
        let m = merged
            .iter()
            .find(|m| m.id == "brand-new-remote-0.6b")
            .expect("remote new model should be merged");
        assert_eq!(m.description.as_deref(), Some("remote desc"));
        assert!(!m.capabilities.streaming, "sceneTag=non-streaming 应推导为非流式");
        let files = m.files.as_ref().expect("quant variant should be built");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].quant, "Q4_0");
        // 文件大小解析：123MB -> 字节
        assert_eq!(files[0].size_bytes, 123 * 1024 * 1024);
        // 下载源由单一下载地址构造
        let urls = m.download_urls.as_ref().expect("download source");
        assert_eq!(urls.len(), 1);
        assert_eq!(urls[0].url, "https://example.com/brand-new-remote-0.6b-q4_0.gguf");
        // 语言保留远程值
        assert_eq!(m.languages, vec!["zh".to_string(), "en".to_string()]);
    }

    #[test]
    fn remote_new_model_without_download_info_is_skipped() {
        let remote = vec![RemoteModelItem {
            id: "no-download-model".to_string(),
            name: "No Download".to_string(),
            description: Some("x".to_string()),
            source: None,
            download_url: None,
            download_urls: None,
            file_size: None,
            quantization: None,
            scene_tag: None,
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: None,
        }];
        let merged = merge_catalogs(remote);
        assert!(
            merged.iter().all(|m| m.id != "no-download-model"),
            "remote model without download info should be skipped"
        );
    }

    #[test]
    fn remote_variants_override_builtin_files() {
        // 远程提供全量化 variants：应覆盖内置 files，并解析 isRecommended 为默认量化
        let remote = vec![RemoteModelItem {
            id: "parakeet-tdt-0.6b-v3".to_string(),
            name: "Parakeet TDT 0.6B v3".to_string(),
            description: None,
            source: Some("ModelScope".to_string()),
            download_url: Some("https://modelscope.cn/models/voconly/parakeet-tdt-0.6b-v3-gguf/resolve/main/parakeet-tdt-0.6b-v3-Q8_0.gguf".to_string()),
            download_urls: None,
            file_size: Some("705MB".to_string()),
            quantization: Some("Q8_0".to_string()),
            scene_tag: Some("streaming".to_string()),
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: Some(vec![
                RemoteQuantVariant {
                    quantization: "Q4_K_M".to_string(),
                    filename: "parakeet-tdt-0.6b-v3-Q4_K_M.gguf".to_string(),
                    size_bytes: 485425504,
                    is_recommended: false,
                },
                RemoteQuantVariant {
                    quantization: "Q8_0".to_string(),
                    filename: "parakeet-tdt-0.6b-v3-Q8_0.gguf".to_string(),
                    size_bytes: 739508576,
                    is_recommended: true,
                },
            ]),
        }];
        let merged = merge_catalogs(remote);
        let m = merged
            .iter()
            .find(|m| m.id == "parakeet-tdt-0.6b-v3")
            .expect("remote model should be merged");
        let files = m.files.as_ref().expect("variants should be built");
        assert_eq!(files.len(), 2, "远程 variants 应生成全量化文件列表");
        assert_eq!(files[0].quant, "Q4_K_M");
        assert_eq!(files[0].size_bytes, 485425504);
        assert_eq!(files[1].quant, "Q8_0");
        // isRecommended 生效：default_quant 优先推荐版本
        assert_eq!(m.default_quant.as_deref(), Some("Q8_0"));
    }

    #[test]
    fn remote_variants_empty_falls_back_to_builtin() {
        // 远程 variants 为空数组：应回退内置 files，不丢失量化版本
        let remote = vec![RemoteModelItem {
            id: "Qwen3-ASR-1.7B".to_string(),
            name: "Qwen3-ASR 1.7B".to_string(),
            description: None,
            source: None,
            download_url: None,
            download_urls: None,
            file_size: None,
            quantization: None,
            scene_tag: None,
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: Some(Vec::new()),
        }];
        let merged = merge_catalogs(remote);
        let m = merged
            .iter()
            .find(|m| m.id == "Qwen3-ASR-1.7B")
            .expect("remote model should be merged");
        let files = m.files.as_ref().expect("builtin files fallback");
        assert_eq!(files.len(), 3, "内置全量化版本应完整保留");
        assert_eq!(m.default_quant.as_deref(), Some("Q8_0"));
    }

    #[test]
    fn catalog_loads_successfully() {
        assert!(!CATALOG.is_empty(), "catalog should contain models");
    }

    #[test]
    fn scores_are_valid() {
        for model in CATALOG.iter() {
            if let Some(speed) = model.speed_score {
                assert!((0..=100).contains(&speed), "speed_score should be 0-100");
            }
            if let Some(acc) = model.accuracy_score {
                assert!((0..=100).contains(&acc), "accuracy_score should be 0-100");
            }
        }
    }

    #[test]
    fn can_find_models() {
        // Original case
        assert!(find_model("Qwen3-ASR-1.7B").is_some());
        assert!(find_model("cohere-transcribe-03-2026").is_some());
        // Lowercase (from get_base_model_id)
        assert!(find_model("qwen3-asr-1.7b").is_some());
        assert!(find_model("parakeet-unified-en-0.6b").is_some());
    }

    #[test]
    fn deserialize_new_fields() {
        // Test deserialization with new fields (backend, size, download_urls, files, default_quant)
        let json_data = r#"{
            "id": "test-model",
            "name": "Test Model",
            "backend": "TranscribeCpp",
            "languages": ["zh", "en"],
            "capabilities": {
                "streaming": true,
                "translate": false,
                "lang_detect": true
            },
            "size": "1.7B",
            "download_urls": [
                {
                    "name": "HuggingFace",
                    "url": "https://huggingface.co/test/model",
                    "is_china_accessible": false,
                    "priority": 1
                }
            ],
            "files": [
                {
                    "filename": "model-q5_k_m.gguf",
                    "quant": "Q5_K_M",
                    "size_bytes": 1700000000
                }
            ],
            "default_quant": "Q5_K_M",
            "speed_score": 85,
            "accuracy_score": 90
        }"#;

        let model: CatalogModel =
            serde_json::from_str(json_data).expect("Should deserialize model with new fields");

        assert_eq!(model.id, "test-model");
        assert_eq!(model.backend, Some("TranscribeCpp".to_string()));
        assert_eq!(model.size, Some("1.7B".to_string()));
        assert!(model.download_urls.is_some());
        assert!(model.files.is_some());
        assert_eq!(model.default_quant, Some("Q5_K_M".to_string()));

        let urls = model.download_urls.unwrap();
        assert_eq!(urls.len(), 1);
        assert_eq!(urls[0].name, "HuggingFace");
        assert_eq!(urls[0].priority, 1);

        let files = model.files.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].quant, "Q5_K_M");
        assert_eq!(files[0].size_bytes, 1700000000);
    }

    #[test]
    fn backward_compatibility() {
        // Test that models without new fields still work
        let json_data = r#"{
            "id": "legacy-model",
            "name": "Legacy Model",
            "languages": ["zh"],
            "capabilities": {
                "streaming": false,
                "translate": false,
                "lang_detect": true
            }
        }"#;

        let model: CatalogModel = serde_json::from_str(json_data)
            .expect("Should deserialize legacy model without new fields");

        assert_eq!(model.id, "legacy-model");
        assert_eq!(model.backend, None);
        assert_eq!(model.size, None);
        assert!(model.download_urls.is_none());
        assert!(model.files.is_none());
        assert_eq!(model.default_quant, None);
    }

    #[test]
    fn presets_generated_correctly() {
        let presets: Vec<_> = CATALOG
            .iter()
            .filter(|m| m.backend.as_deref() != Some("LLM"))
            .flat_map(|m| m.to_presets())
            .collect();

        assert!(!presets.is_empty(), "should generate presets");

        // 验证模型有分数
        let qwen = presets.iter().find(|p| p.id == "Qwen3-ASR-1.7B");
        assert!(qwen.is_some());
        let qwen = qwen.unwrap();
        assert!(qwen.accuracy_score.is_some());
        assert!(qwen.speed_score.is_some());
    }

    #[test]
    fn all_models_have_required_fields() {
        for model in CATALOG.iter() {
            assert!(!model.id.is_empty(), "model should have id");
            assert!(!model.name.is_empty(), "model should have name");
            assert!(!model.languages.is_empty(), "model should have languages");
        }
    }
}
