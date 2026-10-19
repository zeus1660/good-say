//! Quantization version utilities
//!
//! Provides utilities for handling GGUF quantization versions.
//! Used for:
//! - Determining which quantization version to use when multiple are available
//! - Ordering quantization versions by quality

/// Get the priority of a quantization version.
///
/// Higher values indicate higher quality (and usually larger file size).
/// Returns 0 for unknown quantization versions.
///
/// Priority ordering (from highest to lowest):
/// ```text
/// F32 > F16 > BF16 > Q8_0 > Q6_K > Q5_K_M > Q5_K_S > Q5_0 > Q4_K_M > Q4_K_S > Q4_0 > Q3_K_M > Q3_K_L > Q3_K_S > Q2_K
/// ```
pub fn quant_priority(quant: &str) -> u8 {
    let quant_lower = quant.to_lowercase();
    match quant_lower.as_str() {
        "q8_0" => 80,
        "q6_k" => 70,
        "q5_k_m" => 65,
        "q5_k_s" => 64,
        "q5_0" => 60,
        "q4_k_m" => 55,
        "q4_k_s" => 54,
        "q4_0" => 50,
        "q3_k_m" => 45,
        "q3_k_l" => 44,
        "q3_k_s" => 43,
        "q2_k" => 30,
        "f32" => 100,
        "f16" => 90,
        "bf16" => 85,
        _ => 0, // Unknown quantization version
    }
}

/// Compare two quantization versions and return the higher quality one.
///
/// # Examples
/// ```
/// use goodsay::utils::quant::higher_quant;
/// assert_eq!(higher_quant("Q5_K_M", "Q4_0"), "Q5_K_M");
/// assert_eq!(higher_quant("Q8_0", "Q5_K_M"), "Q8_0");
/// ```
pub fn higher_quant<'a>(a: &'a str, b: &'a str) -> &'a str {
    if quant_priority(a) >= quant_priority(b) {
        a
    } else {
        b
    }
}

/// Check if a quantization version is valid.
///
/// Valid quantization versions:
/// - Q8_0, Q6_K, Q5_K_M, Q5_K_S, Q5_0, Q4_K_M, Q4_K_S, Q4_0, Q3_K_M, Q3_K_L, Q3_K_S, Q2_K
/// - F32, F16, BF16
pub fn is_valid_quant(quant: &str) -> bool {
    // 容忍中文标签（如 "fp16 原始"），仅校验空白前的量化 token
    let token = quant.split_whitespace().next().unwrap_or(quant);
    let quant_lower = token.to_lowercase();
    // "fp16" 是 "F16" 的常见别名（部分服务端变体用 fp16 标注）
    let quant_lower = if quant_lower == "fp16" {
        "f16".to_string()
    } else {
        quant_lower
    };
    matches!(
        quant_lower.as_str(),
        "q8_0"
            | "q6_k"
            | "q5_k_m"
            | "q5_k_s"
            | "q5_0"
            | "q4_k_m"
            | "q4_k_s"
            | "q4_0"
            | "q3_k_m"
            | "q3_k_l"
            | "q3_k_s"
            | "q2_k"
            | "f32"
            | "f16"
            | "bf16"
    )
}

/// Sanitize a quantization label by stripping trailing display labels.
///
/// Some catalogs append a Chinese display label after the quant token
/// (e.g. "fp16 原始", "q8_0 量化"). This extracts only the first
/// whitespace-delimited token, preserving valid quant names untouched.
///
/// # Examples
/// ```
/// use goodsay::utils::quant::sanitize_quant_label;
/// assert_eq!(sanitize_quant_label("fp16 原始"), "fp16");
/// assert_eq!(sanitize_quant_label("q8_0"), "q8_0");
/// assert_eq!(sanitize_quant_label(""), "");
/// ```
pub fn sanitize_quant_label(quant: &str) -> &str {
    quant.split_whitespace().next().unwrap_or(quant)
}

/// Normalize a quantization name to the canonical uppercase form.
///
/// Strips trailing display labels (e.g. "fp16 原始") and maps aliases to
/// the standard GGUF name ("fp16" -> "F16"). Unknown/non-quant input is
/// uppercased as-is so callers can still rely on case-insensitive matching.
///
/// # Examples
/// ```
/// use goodsay::utils::quant::normalize_quant;
/// assert_eq!(normalize_quant("fp16 原始"), "F16");
/// assert_eq!(normalize_quant("fp16"), "F16");
/// assert_eq!(normalize_quant("q8_0"), "Q8_0");
/// assert_eq!(normalize_quant("Q5_K_M"), "Q5_K_M");
/// assert_eq!(normalize_quant(""), "");
/// ```
pub fn normalize_quant(quant: &str) -> String {
    let token = sanitize_quant_label(quant);
    let lower = token.to_lowercase();
    if lower == "fp16" {
        "F16".to_string()
    } else {
        token.to_uppercase()
    }
}

/// Extract quantization suffix from a model ID.
///
/// Returns the quantization suffix if present, otherwise None.
///
/// # Examples
/// ```
/// use goodsay::utils::quant::extract_quant_suffix;
/// assert_eq!(extract_quant_suffix("parakeet-unified-en-0.6b-Q8_0"), Some("Q8_0".to_string()));
/// assert_eq!(extract_quant_suffix("parakeet-unified-en-0.6b"), None);
/// assert_eq!(extract_quant_suffix("qwen3-asr-1.7b-q5_k_m"), Some("Q5_K_M".to_string()));
/// ```
pub fn extract_quant_suffix(model_id: &str) -> Option<String> {
    // Remove file extension first if present
    let name = model_id
        .strip_suffix(".gguf")
        .or_else(|| model_id.strip_suffix(".bin"))
        .or_else(|| model_id.strip_suffix(".onnx"))
        .unwrap_or(model_id);

    let name_lower = name.to_lowercase();

    // Find all separator positions and check from right to left
    let mut pos = name_lower.len();
    while pos > 0 {
        // Find the next separator from right
        let next_sep = name_lower[..pos]
            .chars()
            .rev()
            .position(|c| c == '-' || c == '_')
            .map(|i| pos - i - 1);

        match next_sep {
            Some(sep_pos) => {
                let potential_quant = &name_lower[sep_pos + 1..];
                if is_valid_quant(potential_quant) {
                    // 返回规范化大写形式（如 "fp16" -> "F16"）
                    return Some(normalize_quant(potential_quant));
                }
                pos = sep_pos;
            }
            None => break,
        }
    }

    None
}

/// Extract quantization version from a filename.
///
/// Only supports standard format: `<model-name>-<quant>.gguf`
///
/// # Examples
/// ```
/// use goodsay::utils::quant::extract_quant_from_filename;
/// assert_eq!(extract_quant_from_filename("qwen3-asr-1.7b-q5_k_m.gguf"), Some("Q5_K_M".to_string()));
/// assert_eq!(extract_quant_from_filename("model.gguf"), None);  // Invalid format
/// assert_eq!(extract_quant_from_filename("my-model-v1.gguf"), None);  // Unknown quantization
/// ```
pub fn extract_quant_from_filename(filename: &str) -> Option<String> {
    // Remove extension
    let name = filename
        .strip_suffix(".gguf")
        .or_else(|| filename.strip_suffix(".bin"))?;

    // Find the last '-' and extract potential quantization version
    let last_dash = name.rfind('-')?;
    let potential_quant = &name[last_dash + 1..];

    // 容忍中文标签（如 "fp16 原始"），仅校验空白前的量化 token
    let quant_token = potential_quant
        .split_whitespace()
        .next()
        .unwrap_or(potential_quant);

    // Validate if it's a known quantization version
    if is_valid_quant(quant_token) {
        // Normalize to canonical uppercase (e.g., "q5_k_m" -> "Q5_K_M", "fp16" -> "F16")
        Some(normalize_quant(quant_token))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_quant_priority() {
        assert!(quant_priority("Q8_0") > quant_priority("Q5_K_M"));
        assert!(quant_priority("Q5_K_M") > quant_priority("Q4_0"));
        assert!(quant_priority("F16") > quant_priority("Q8_0"));
        assert_eq!(quant_priority("UNKNOWN"), 0);
    }

    #[test]
    fn test_higher_quant() {
        assert_eq!(higher_quant("Q5_K_M", "Q4_0"), "Q5_K_M");
        assert_eq!(higher_quant("Q4_0", "Q5_K_M"), "Q5_K_M");
        assert_eq!(higher_quant("Q8_0", "Q5_K_M"), "Q8_0");
    }

    #[test]
    fn test_is_valid_quant() {
        assert!(is_valid_quant("Q5_K_M"));
        assert!(is_valid_quant("q5_k_m")); // Case insensitive
        assert!(is_valid_quant("F16"));
        assert!(is_valid_quant("fp16 原始")); // 容忍中文标签
        assert!(!is_valid_quant("UNKNOWN"));
    }

    #[test]
    fn test_sanitize_quant_label() {
        assert_eq!(sanitize_quant_label("fp16 原始"), "fp16");
        assert_eq!(sanitize_quant_label("q8_0"), "q8_0");
        assert_eq!(sanitize_quant_label("Q5_K_M 量化"), "Q5_K_M");
        assert_eq!(sanitize_quant_label(""), "");
    }

    #[test]
    fn test_normalize_quant() {
        assert_eq!(normalize_quant("fp16 原始"), "F16");
        assert_eq!(normalize_quant("fp16"), "F16");
        assert_eq!(normalize_quant("q8_0"), "Q8_0");
        assert_eq!(normalize_quant("Q5_K_M"), "Q5_K_M");
        assert_eq!(normalize_quant("F16"), "F16");
        assert_eq!(normalize_quant(""), "");
    }

    #[test]
    fn test_extract_quant_from_filename() {
        assert_eq!(
            extract_quant_from_filename("qwen3-asr-1.7b-q5_k_m.gguf"),
            Some("Q5_K_M".to_string())
        );
        assert_eq!(
            extract_quant_from_filename("parakeet-tdt-1.1b-q8_0.gguf"),
            Some("Q8_0".to_string())
        );
        assert_eq!(
            extract_quant_from_filename("whisper-large-v3-q5_0.gguf"),
            Some("Q5_0".to_string())
        );
        assert_eq!(
            extract_quant_from_filename("whisper base-fp16 原始.gguf"),
            Some("F16".to_string())
        ); // 容忍中文标签 + fp16 别名归一化
        assert_eq!(
            extract_quant_from_filename("whisper base-fp16.gguf"),
            Some("F16".to_string())
        ); // 纯 fp16 别名
        assert_eq!(extract_quant_from_filename("model.gguf"), None); // No quantization
        assert_eq!(extract_quant_from_filename("my-model-v1.gguf"), None); // Unknown quantization
    }

    #[test]
    fn test_extract_quant_suffix() {
        // 带量化后缀
        assert_eq!(
            extract_quant_suffix("parakeet-unified-en-0.6b-Q8_0"),
            Some("Q8_0".to_string())
        );
        assert_eq!(
            extract_quant_suffix("qwen3-asr-1.7b-q5_k_m"),
            Some("Q5_K_M".to_string())
        );
        assert_eq!(
            extract_quant_suffix("sensevoice-small-F16"),
            Some("F16".to_string())
        );
        assert_eq!(
            extract_quant_suffix("whisper-base-fp16"),
            Some("F16".to_string())
        ); // fp16 别名归一化

        // 不带量化后缀
        assert_eq!(extract_quant_suffix("parakeet-unified-en-0.6b"), None);
        assert_eq!(extract_quant_suffix("sensevoice-small"), None);

        // 带文件扩展名
        assert_eq!(
            extract_quant_suffix("parakeet-unified-en-0.6b-Q8_0.gguf"),
            Some("Q8_0".to_string())
        );
    }
}
