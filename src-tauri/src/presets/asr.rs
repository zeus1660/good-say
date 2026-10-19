//! ASR Model Presets
//!
//! Server-supplied catalog entries for ASR (Automatic Speech Recognition) models.
//!
//! ⚠️ 职责说明（重构后）:
//! - 本文件的预设仅用于 Catalog UI 展示（下载前）
//! - 提供下载链接、展示名称、描述等信息
//! - 运行时能力（languages, supports_streaming 等）从 GGUF Header 读取
//! - 预设文件中的能力字段已废弃，仅用于 fallback 场景
//!
//! 架构原则：
//! - GGUF Header 是能力的唯一真实来源
//! - 预设文件仅用于 Catalog 展示（下载信息、展示名称）
//! - 运行时验证作为最终兜底
//!
//! 支持的模型包括：
//! - Qwen3-ASR (GGUF, Chinese SOTA)
//! - Cohere Transcribe (GGUF, HF Open ASR #1)
//! - Nemotron 3.5 ASR (GGUF, streaming, low latency)
//! - Parakeet TDT v3 (GGUF, European languages)
//! - Parakeet Unified EN (GGUF, English optimized)
//! - Whisper Large v3 Turbo (GGUF, 100+ languages)

use super::ModelPreset;
use crate::backends::BackendType;
use crate::catalog::{merged_catalog, CatalogModel};

fn asr_presets_from_catalog(catalog: Vec<CatalogModel>) -> Vec<ModelPreset> {
    catalog
        .into_iter()
        .filter(|model| model.backend.as_deref() != Some("LLM"))
        .map(|model| model.to_preset())
        .collect()
}

fn filter_by_backend(presets: &[ModelPreset], backend: BackendType) -> Vec<ModelPreset> {
    presets
        .iter()
        .filter(|preset| preset.backend == Some(backend))
        .cloned()
        .collect()
}

fn filter_by_language(presets: &[ModelPreset], language: &str) -> Vec<ModelPreset> {
    presets
        .iter()
        .filter(|preset| preset.languages.iter().any(|item| item == language))
        .cloned()
        .collect()
}

/// Get all ASR model presets (服务端下发清单动态生成)
///
/// 十九测：数据源为「服务端下发 + 本地数据库缓存」的目录
/// （拉取失败时使用本地缓存，不再有内置硬编码清单）。
///
/// 每个模型只返回一个 preset（使用 default_quant），
/// 不再支持多个量化版本的独立展示。
pub fn get_asr_presets() -> Vec<ModelPreset> {
    asr_presets_from_catalog(merged_catalog())
}

/// Get ASR preset by backend type
pub fn get_asr_presets_by_backend(backend: BackendType) -> Vec<ModelPreset> {
    filter_by_backend(&get_asr_presets(), backend)
}

/// Get ASR preset by language support
pub fn get_asr_presets_by_language(language: &str) -> Vec<ModelPreset> {
    filter_by_language(&get_asr_presets(), language)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::presets::ModelType;

    fn fixture_model(id: &str, backend: &str, languages: &[&str]) -> CatalogModel {
        CatalogModel {
            id: id.to_string(),
            name: id.to_string(),
            architecture: None,
            backend: Some(backend.to_string()),
            languages: languages
                .iter()
                .map(|language| language.to_string())
                .collect(),
            capabilities: crate::catalog::CatalogCapabilities {
                streaming: false,
                translate: id == "whisper-large-v3-turbo",
                lang_detect: true,
            },
            speed_score: Some(80),
            accuracy_score: Some(90),
            description: Some("test catalog entry".to_string()),
            size: Some("1.7GB".to_string()),
            download_urls: Some(vec![crate::catalog::DownloadSource {
                name: "Test mirror".to_string(),
                url: "https://example.invalid/models/".to_string(),
                is_china_accessible: true,
                priority: 0,
            }]),
            sources: None,
            files: Some(vec![crate::catalog::CatalogFile {
                filename: format!("{id}-Q5_K_M.gguf"),
                quant: "Q5_K_M".to_string(),
                size_bytes: 1024 * 1024,
            }]),
            default_quant: Some("Q5_K_M".to_string()),
            logo: None,
        }
    }

    fn fixture_presets() -> Vec<ModelPreset> {
        asr_presets_from_catalog(vec![
            fixture_model("Qwen3-ASR-1.7B", "TranscribeCpp", &["zh", "en"]),
            fixture_model(
                "whisper-large-v3-turbo",
                "TranscribeCpp",
                &["zh", "en", "de"],
            ),
            fixture_model("test-llm", "LLM", &["en"]),
        ])
    }

    #[test]
    fn test_server_catalog_maps_only_asr_models() {
        let presets = fixture_presets();
        assert_eq!(presets.len(), 2);
        for preset in &presets {
            assert!(preset.is_asr());
            assert!(preset.backend.is_some());
            assert!(preset.n_gpu_layers.is_none());
            assert!(preset.n_ctx.is_none());
            assert!(preset.recommended.is_none());
        }
    }

    #[test]
    fn test_catalog_metadata_and_filters() {
        let presets = fixture_presets();
        let gguf_presets = filter_by_backend(&presets, BackendType::TranscribeCpp);
        assert_eq!(gguf_presets.len(), 2);

        let qwen3 = gguf_presets.iter().find(|p| p.id == "Qwen3-ASR-1.7B");
        assert!(qwen3.is_some());
        let qwen3 = qwen3.unwrap();
        assert!(qwen3.languages.contains(&"zh".to_string()));
        assert!(qwen3.supports_streaming == Some(false)); // Qwen3-ASR 不支持流式
                                                          // Should have filename and quant fields
        assert!(qwen3.filename.is_some());
        assert!(qwen3.quant.is_some());

        let whisper = gguf_presets
            .iter()
            .find(|p| p.id == "whisper-large-v3-turbo");
        assert!(whisper.is_some());
        let whisper = whisper.unwrap();
        assert!(whisper.supports_translation == Some(true));
        // Should have filename and quant fields
        assert!(whisper.filename.is_some());
        assert!(whisper.quant.is_some());
    }

    #[test]
    fn test_language_filtering() {
        let presets = fixture_presets();
        assert_eq!(filter_by_language(&presets, "zh").len(), 2);
        assert_eq!(filter_by_language(&presets, "en").len(), 2);
        assert_eq!(filter_by_language(&presets, "de").len(), 1);
    }

    #[test]
    fn test_asr_preset_serialization_roundtrip() {
        let presets = fixture_presets();
        for preset in &presets {
            let json = serde_json::to_string(preset).expect("Serialization failed");
            let decoded: ModelPreset = serde_json::from_str(&json).expect("Deserialization failed");
            assert_eq!(decoded.id, preset.id);
            assert_eq!(decoded.model_type, ModelType::Asr);
        }
    }
}
