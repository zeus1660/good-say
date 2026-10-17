//! Model catalog loaded from server (`GET /api/models/`) and persisted locally.
//!
//! 服务端下发唯一数据源（本地数据库持久化）：
//! - 启动/刷新时异步拉取 `GET {base}/api/models/`，base 优先读环境变量
//!   `VOCONLY_UPDATE_URL`，未设置则回退 `https://www.good-say.com`
//! - 拉取成功后全量写入本地数据库（model_catalog.db），离线时从库加载缓存
//! - 不再有内置硬编码清单（catalog.json 已移除）

use crate::backends::BackendType;
use crate::presets::{DownloadSourceInfo, ModelPreset, SourceLink};
use crate::utils::normalize_quant;
use log::{info, warn};
use once_cell::sync::Lazy;
use serde::Deserialize;
use std::sync::Mutex;

mod catalog_db;

/// 远程清单默认地址（未设置 `VOCONLY_UPDATE_URL` 时的回退）
const DEFAULT_CATALOG_BASE_URL: &str = "https://www.good-say.com";
/// 远程清单地址环境变量
const CATALOG_ENV_VAR: &str = "VOCONLY_UPDATE_URL";
/// 远程拉取超时（秒）
const CATALOG_TIMEOUT_SECS: u64 = 15;
/// 远程拉取自定义 UA
const CATALOG_USER_AGENT: &str = "GoodSay-Catalog";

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
    /// Brand logo: full URL or builtin icon filename (e.g. qwen.png / nvidia.svg)
    #[serde(default)]
    pub logo: Option<String>,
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

/// 拼接变体下载 URL：
/// - base 以 `/` 结尾 → 视为目录，直接拼 filename
/// - base 无尾斜杠且最后一段含扩展名 → 视为已含文件名的完整 URL，取目录部分再拼 filename
/// - base 无尾斜杠且最后一段无扩展名 → 视为无尾斜杠目录，直接拼 filename
fn join_download_url(base: &str, filename: &str) -> String {
    if base.ends_with('/') {
        format!("{}{}", base, filename)
    } else {
        let last_seg = base.rsplit('/').next().unwrap_or("");
        if last_seg.contains('.') {
            match base.rfind('/') {
                Some(idx) => format!("{}/{}", &base[..idx], filename),
                None => filename.to_string(),
            }
        } else {
            format!("{}/{}", base, filename)
        }
    }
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
                    .map(|f| {
                        // 规范化量化名：剥离中文标签并统一大写（"fp16 原始" -> "F16"），
                        // 与磁盘扫描提取结果一致，避免已下载判定与下载文件名不一致
                        let quant = normalize_quant(&f.quant);
                        QuantVariant {
                            quant: quant.clone(),
                            filename: f.filename.clone(),
                            size_bytes: f.size_bytes,
                            is_recommended: self
                                .default_quant
                                .as_ref()
                                .map(|q| normalize_quant(q))
                                == Some(quant.clone()),
                        }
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
            // Determine default quantization (Q5_K_M if not specified or empty)
            let default_quant = self
                .default_quant
                .as_ref()
                .filter(|q| !q.trim().is_empty())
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
                                url: join_download_url(&u.url, &f.filename),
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
                preset.logo = self.logo.clone();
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
                                url: join_download_url(&u.url, &f.filename),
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
                preset.logo = self.logo.clone();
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
        preset.logo = self.logo.clone();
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

// ===== 通用 KV 配置（config_kv 表，供前端 about/brand/announcement 落库） =====

/// 保存服务端下发的配置条目（key 如 about/brand/announcement，value 为 JSON 原样字符串）
pub fn save_app_config(entries: Vec<(String, String)>) -> Result<(), String> {
    catalog_db::save_config(&entries)
}

/// 读取全部配置条目（无数据返回空列表）
pub fn load_app_config() -> Vec<(String, String)> {
    catalog_db::load_config()
}

/// 清空配置条目（keys 为空则清空整表）
pub fn clear_app_config(keys: Vec<String>) -> Result<(), String> {
    catalog_db::clear_config(&keys)
}

/// 模型清单内存覆盖层（服务端下发/本地数据库加载后写入）
static REMOTE_OVERLAY: Lazy<Mutex<Option<Vec<CatalogModel>>>> =
    Lazy::new(|| Mutex::new(None));

/// 获取当前生效的目录（服务端下发为准；无数据返回空列表）
pub fn merged_catalog() -> Vec<CatalogModel> {
    let overlay = REMOTE_OVERLAY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    overlay.clone().unwrap_or_default()
}

/// Find a model by ID (case-insensitive match)
///
/// Note: Uses case-insensitive matching because `get_base_model_id` returns
/// lowercase IDs, but server model ids preserve original case (e.g., "Qwen3-ASR-1.7B").
/// 从「服务端下发 + 本地数据库缓存」的目录中查找。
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
pub(crate) struct RemoteModelItem {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) description: Option<String>,
    #[serde(default)]
    pub(crate) source: Option<String>,
    /// 服务端形式：`downloadUrl`（单个下载地址）
    #[serde(default)]
    pub(crate) download_url: Option<String>,
    /// 契约形式：`download_urls`（下载源数组）
    #[serde(default, alias = "download_urls")]
    pub(crate) download_urls: Option<Vec<RemoteDownloadSource>>,
    /// 服务端形式：`fileSize`（兼容两种下发类型：字符串 "0.6B"/"123MB" 或数字字节数）
    #[serde(default, alias = "size", deserialize_with = "de_opt_file_size")]
    pub(crate) file_size: Option<String>,
    /// 服务端形式：`quantization`
    #[serde(default, alias = "quant")]
    pub(crate) quantization: Option<String>,
    /// 服务端形式：`sceneTag`（streaming / non-streaming）
    #[serde(default, alias = "streaming")]
    pub(crate) scene_tag: Option<String>,
    /// 契约形式：`streaming`（布尔）
    #[serde(default)]
    pub(crate) streaming: Option<bool>,
    #[serde(default)]
    pub(crate) languages: Vec<String>,
    #[serde(default)]
    pub(crate) accuracy_score: Option<u32>,
    #[serde(default)]
    pub(crate) speed_score: Option<u32>,
    /// 服务端形式：`variants`（全量化版本数组）
    #[serde(default)]
    pub(crate) variants: Option<Vec<RemoteQuantVariant>>,
    /// 品牌 logo：完整 URL 或内置图标文件名（服务端下发）
    #[serde(default)]
    pub(crate) logo: Option<String>,
}

/// 远程量化版本条目（服务端 variants 数组元素）
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteQuantVariant {
    #[serde(default)]
    pub(crate) quantization: String,
    #[serde(default)]
    pub(crate) filename: String,
    #[serde(default)]
    pub(crate) size_bytes: u64,
    #[serde(default)]
    pub(crate) is_recommended: bool,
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

/// `fileSize` 兼容反序列化：服务端可能下发字符串（"0.6B"/"123MB"）或数字（字节数）
fn de_opt_file_size<'de, D>(d: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StrOrNum {
        Str(String),
        Num(i64),
        Float(f64),
    }
    match Option::<StrOrNum>::deserialize(d)? {
        None => Ok(None),
        Some(StrOrNum::Str(s)) => Ok(Some(s)),
        Some(StrOrNum::Num(n)) => Ok(Some(n.to_string())),
        Some(StrOrNum::Float(f)) => Ok(Some(f.to_string())),
    }
}

/// 将远程条目映射为 `CatalogModel`（服务端下发为准，缺失字段用默认值）
fn remote_to_catalog_model(item: RemoteModelItem) -> CatalogModel {
    // streaming 判定：scene_tag 优先，其次 streaming 布尔，默认 false
    let streaming = match (&item.scene_tag, item.streaming) {
        (Some(tag), _) => tag.eq_ignore_ascii_case("streaming"),
        (None, Some(s)) => s,
        (None, None) => false,
    };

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

    // 量化变体：优先服务端 variants（全量化版本），其次按 quantization 构造单变体
    let files = item
        .variants
        .as_ref()
        .filter(|vs| !vs.is_empty())
        .map(|vs| {
            vs.iter()
                .filter(|v| !v.filename.trim().is_empty() && !v.quantization.trim().is_empty())
                .map(|v| CatalogFile {
                    filename: v.filename.clone(),
                    // 写入 DB 前规范化量化名（剥离中文标签、统一大写）
                    quant: normalize_quant(&v.quantization),
                    size_bytes: v.size_bytes,
                })
                .collect::<Vec<_>>()
        })
        .filter(|files| !files.is_empty())
        .or_else(|| {
            item.quantization
                .as_ref()
                .filter(|q| !q.trim().is_empty())
                .map(|quant| {
                    let quant = normalize_quant(quant);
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
                        quant,
                        size_bytes: item
                            .file_size
                            .as_deref()
                            .and_then(parse_size_to_bytes)
                            .unwrap_or(0),
                    }]
                })
        });

    // 推荐量化：优先服务端 quantization（空串视为缺失），其次 variants 中 is_recommended
    let default_quant = item
        .quantization
        .clone()
        .filter(|q| !q.trim().is_empty())
        .map(|q| normalize_quant(&q))
        .or_else(|| {
            item.variants
                .as_ref()
                .and_then(|vs| vs.iter().find(|v| v.is_recommended))
                .map(|v| normalize_quant(&v.quantization))
        });

    CatalogModel {
        id: item.id,
        name: item.name,
        architecture: None,
        backend: None,
        languages: item.languages,
        capabilities: CatalogCapabilities {
            streaming,
            translate: false,
            lang_detect: false,
        },
        speed_score: item.speed_score,
        accuracy_score: item.accuracy_score,
        description: item.description,
        size: item.file_size,
        download_urls: if download_sources.is_empty() {
            None
        } else {
            Some(download_sources)
        },
        sources: None,
        files,
        default_quant,
        logo: item.logo,
    }
}

/// 服务端下发清单 → `CatalogModel` 列表（无内置兜底）
///
/// 跳过完全无下载信息的条目（无法展示也无法下载）。
fn remote_items_to_catalog(items: Vec<RemoteModelItem>) -> Vec<CatalogModel> {
    items
        .into_iter()
        .filter(|item| item.download_url.is_some() || item.download_urls.is_some())
        .map(remote_to_catalog_model)
        .collect()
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

/// 从远程拉取模型清单并全量持久化到本地数据库（十九测）
///
/// - 地址优先读环境变量 `VOCONLY_UPDATE_URL`，未设置则回退 `https://www.good-say.com`
/// - 约 15s 超时 + 自定义 UA（复用 updater.rs 的 reqwest 模式）
/// - 拉取成功后全量落库（model_catalog.db）并更新内存 overlay；
///   拉取失败时保持本地数据库缓存的 overlay（离线可用）
pub async fn refresh_catalog_from_remote() {
    // 0. 先用本地数据库缓存填充 overlay（离线启动也有数据）
    load_overlay_from_db();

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
            warn!("[Catalog] Failed to create HTTP client, keep local cache: {}", e);
            return;
        }
    };

    let response = match client.get(&url).send().await {
        Ok(r) => r,
        Err(e) => {
            warn!("[Catalog] Remote catalog request failed, keep local cache: {}", e);
            return;
        }
    };

    if !response.status().is_success() {
        warn!(
            "[Catalog] Remote catalog HTTP {}, keep local cache",
            response.status()
        );
        return;
    }

    let parsed: RemoteCatalogResponse = match response.json().await {
        Ok(p) => p,
        Err(e) => {
            warn!("[Catalog] Failed to parse remote catalog, keep local cache: {}", e);
            return;
        }
    };

    // maxItems 仅作兼容读取，不再用于截断：服务端下发多少模型就全量展示多少
    let items = parsed.items;

    if items.is_empty() {
        warn!("[Catalog] Remote catalog returned empty items, keep local cache");
        return;
    }

    // 全量持久化到本地数据库（失败不阻断内存 overlay 更新）
    if let Err(e) = catalog_db::upsert_all(&items) {
        warn!("[Catalog] Failed to persist remote catalog to db: {}", e);
    }

    let models = remote_items_to_catalog(items);
    info!(
        "[Catalog] Remote catalog applied: {} models (server as source of truth)",
        models.len()
    );

    if let Ok(mut overlay) = REMOTE_OVERLAY.lock() {
        *overlay = Some(models);
        info!("[Catalog] Remote catalog overlay updated");
    }
}

/// 从本地数据库加载模型清单缓存到 overlay（离线/启动早期兜底）
fn load_overlay_from_db() {
    let items = catalog_db::load_all();
    if items.is_empty() {
        return;
    }
    let models = remote_items_to_catalog(items);
    let count = models.len();
    if let Ok(mut overlay) = REMOTE_OVERLAY.lock() {
        *overlay = Some(models);
        info!("[Catalog] Loaded {} models from local db cache", count);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_new_model_builds_quant_variant_and_parses_size() {
        // 全新远程模型（服务端下发）：按 quantization/file_size 构造单量化变体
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
            logo: None,
        }];
        let merged = remote_items_to_catalog(remote);
        let m = merged
            .iter()
            .find(|m| m.id == "brand-new-remote-0.6b")
            .expect("remote new model should be mapped");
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
            logo: None,
        }];
        let merged = remote_items_to_catalog(remote);
        assert!(
            merged.iter().all(|m| m.id != "no-download-model"),
            "remote model without download info should be skipped"
        );
    }

    #[test]
    fn remote_variants_build_full_files() {
        // 服务端提供全量化 variants：生成全量化文件列表，isRecommended 决定默认量化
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
            logo: None,
        }];
        let merged = remote_items_to_catalog(remote);
        let m = merged
            .iter()
            .find(|m| m.id == "parakeet-tdt-0.6b-v3")
            .expect("remote model should be mapped");
        let files = m.files.as_ref().expect("variants should be built");
        assert_eq!(files.len(), 2, "服务端 variants 应生成全量化文件列表");
        assert_eq!(files[0].quant, "Q4_K_M");
        assert_eq!(files[0].size_bytes, 485425504);
        assert_eq!(files[1].quant, "Q8_0");
        // isRecommended 生效：default_quant 优先推荐版本
        assert_eq!(m.default_quant.as_deref(), Some("Q8_0"));
    }

    #[test]
    fn join_download_url_handles_full_file_and_dir() {
        // 场景1：base 已含文件名（服务端 downloadUrl 直接给文件），应取目录部分再拼变体名
        let base = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin";
        assert_eq!(
            join_download_url(base, "ggml-base-q8_0.bin"),
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin"
        );
        // 场景2：base 为目录（尾斜杠），直接拼接
        let dir_base = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";
        assert_eq!(
            join_download_url(dir_base, "ggml-base-q8_0.bin"),
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin"
        );
        // 场景3：base 为无尾斜杠目录
        let dir_base2 = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";
        assert_eq!(
            join_download_url(dir_base2, "ggml-base-q8_0.bin"),
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin"
        );
    }

    #[test]
    fn whisper_base_empty_quant_falls_back_to_recommended_variant() {
        // Whisper base 场景：quantization 为空串，variants 提供 fp16/q8_0，isRecommended 指向 q8_0
        let remote = vec![RemoteModelItem {
            id: "whisper-base".to_string(),
            name: "Whisper base".to_string(),
            description: None,
            source: Some("HuggingFace".to_string()),
            download_url: Some("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin".to_string()),
            download_urls: None,
            file_size: Some("142MB".to_string()),
            quantization: Some("".to_string()),
            scene_tag: Some("streaming".to_string()),
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: Some(vec![
                RemoteQuantVariant {
                    quantization: "fp16".to_string(),
                    filename: "ggml-base-fp16.bin".to_string(),
                    size_bytes: 148502584,
                    is_recommended: false,
                },
                RemoteQuantVariant {
                    quantization: "q8_0".to_string(),
                    filename: "ggml-base-q8_0.bin".to_string(),
                    size_bytes: 74251296,
                    is_recommended: true,
                },
            ]),
            logo: None,
        }];
        let merged = remote_items_to_catalog(remote);
        let m = merged
            .iter()
            .find(|m| m.id == "whisper-base")
            .expect("whisper base should be mapped");
        // 空 quantization 不污染 default_quant，回退到 isRecommended 的 q8_0（规范化后大写 Q8_0）
        assert_eq!(m.default_quant.as_deref(), Some("Q8_0"));
        // to_preset 生成的下载 URL 不再出现双重文件名
        let preset = m.to_preset();
        let urls = preset.download_urls.clone();
        let q8_url = urls
            .iter()
            .find(|u| u.url.contains("q8_0"))
            .map(|u| u.url.clone())
            .expect("q8_0 url should exist");
        assert!(
            !q8_url.contains("ggml-base.bin/ggml-base-q8_0.bin"),
            "不应出现双重文件名: {}",
            q8_url
        );
        assert!(q8_url.ends_with("resolve/main/ggml-base-q8_0.bin"));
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
    fn remote_item_parses_numeric_file_size() {
        // 生产 API 实测：fileSize 下发为数字（字节数），客户端须兼容解析
        let json_data = r#"{
            "id": "parakeet-tdt-0.6b-v3",
            "name": "Parakeet TDT 0.6B v3",
            "description": "NVIDIA高效流式转写",
            "source": "HuggingFace",
            "downloadUrl": "https://modelscope.cn/models/voconly/parakeet-tdt-0.6b-v3-gguf/resolve/main/parakeet-tdt-0.6b-v3-Q8_0.gguf",
            "fileSize": 739508576,
            "quantization": "Q8_0",
            "logo": "https://www.good-say.com/static/icons/nvidia.svg",
            "sceneTag": "streaming",
            "variants": [
                {"quantization": "Q4_K_M", "filename": "parakeet-tdt-0.6b-v3-Q4_K_M.gguf", "sizeBytes": 485425504, "isRecommended": false},
                {"quantization": "Q8_0", "filename": "parakeet-tdt-0.6b-v3-Q8_0.gguf", "sizeBytes": 739508576, "isRecommended": true}
            ]
        }"#;

        let item: RemoteModelItem = serde_json::from_str(json_data)
            .expect("numeric fileSize should deserialize without error");
        assert_eq!(item.id, "parakeet-tdt-0.6b-v3");
        assert_eq!(item.file_size.as_deref(), Some("739508576"));
        assert_eq!(item.scene_tag.as_deref(), Some("streaming"));
        assert_eq!(item.logo.as_deref(), Some("https://www.good-say.com/static/icons/nvidia.svg"));
        let vs = item.variants.expect("variants should parse");
        assert_eq!(vs.len(), 2);
        assert_eq!(vs[1].size_bytes, 739508576);
        assert!(vs[1].is_recommended);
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
    fn db_roundtrip_persists_and_loads() {
        // 服务端下发（含 Whisper base 全量化 variants）→ 落库 → 读回，数据一致
        use std::sync::atomic::{AtomicU32, Ordering};
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "goodsay_catalog_test_{}.db",
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));

        let items = vec![RemoteModelItem {
            id: "Whisper base".to_string(),
            name: "Whisper base".to_string(),
            description: Some("OpenAI 多语言 ASR，适合轻量同传".to_string()),
            source: Some("官方仓库直链".to_string()),
            download_url: Some(
                "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin"
                    .to_string(),
            ),
            download_urls: None,
            file_size: None,
            quantization: Some("q8_0".to_string()),
            scene_tag: Some("streaming".to_string()),
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: Some(vec![
                RemoteQuantVariant {
                    quantization: "fp16 原始".to_string(),
                    filename: "ggml-base.bin".to_string(),
                    size_bytes: 155189248,
                    is_recommended: false,
                },
                RemoteQuantVariant {
                    quantization: "q8_0".to_string(),
                    filename: "ggml-base-q8_0.bin".to_string(),
                    size_bytes: 85773517,
                    is_recommended: true,
                },
            ]),
            logo: Some("openai.png".to_string()),
        }];

        catalog_db::upsert_all_at(&path, &items).expect("upsert should succeed");
        let loaded = catalog_db::load_all_at(&path);
        assert_eq!(loaded.len(), 1, "应读回 1 个模型");
        let m = &loaded[0];
        assert_eq!(m.id, "Whisper base");
        assert_eq!(m.logo.as_deref(), Some("openai.png"));
        assert_eq!(m.scene_tag.as_deref(), Some("streaming"));
        let vs = m.variants.as_ref().expect("variants should be loaded");
        assert_eq!(vs.len(), 2, "Whisper base 应有 2 个量化版本");
        assert_eq!(vs[0].quantization, "fp16 原始");
        assert_eq!(vs[1].quantization, "q8_0");
        assert_eq!(vs[1].size_bytes, 85773517);
        assert!(vs[1].is_recommended, "q8_0 应为推荐版本");

        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn db_upsert_replaces_old_rows() {
        // 二次全量写入应替换旧数据（不残留）
        use std::sync::atomic::{AtomicU32, Ordering};
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "goodsay_catalog_up_{}.db",
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));

        let first = vec![RemoteModelItem {
            id: "old-model".to_string(),
            name: "Old".to_string(),
            description: None,
            source: None,
            download_url: Some("https://example.com/old.bin".to_string()),
            download_urls: None,
            file_size: None,
            quantization: None,
            scene_tag: None,
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: None,
            logo: None,
        }];
        catalog_db::upsert_all_at(&path, &first).unwrap();

        let second = vec![RemoteModelItem {
            id: "new-model".to_string(),
            name: "New".to_string(),
            description: None,
            source: None,
            download_url: Some("https://example.com/new.bin".to_string()),
            download_urls: None,
            file_size: None,
            quantization: None,
            scene_tag: None,
            streaming: None,
            languages: Vec::new(),
            accuracy_score: None,
            speed_score: None,
            variants: None,
            logo: None,
        }];
        catalog_db::upsert_all_at(&path, &second).unwrap();

        let loaded = catalog_db::load_all_at(&path);
        assert_eq!(loaded.len(), 1, "全量替换后不应残留旧模型");
        assert_eq!(loaded[0].id, "new-model");

        std::fs::remove_file(&path).ok();
    }
}
