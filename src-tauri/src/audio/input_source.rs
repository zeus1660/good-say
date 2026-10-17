//! 输入源枚举与混音权重
//!
//! 会议/同传模式支持三种输入源：仅麦克风 / 仅系统声音 / 麦克风+系统声音混合。
//! 接口设计为平台无关：macOS 用 ScreenCaptureKit，Windows 后续可接 WASAPI loopback。

use serde::{Deserialize, Serialize};

/// 输入源模式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum InputSource {
    /// 仅麦克风（现有 cpal 采集）
    #[default]
    Mic,
    /// 仅系统声音（ScreenCaptureKit / WASAPI loopback）
    System,
    /// 麦克风 + 系统声音 并行采集加权混音
    Mixed,
}

impl InputSource {
    /// 序列化字符串标识，供前端 invoke 使用
    pub fn as_str(&self) -> &'static str {
        match self {
            InputSource::Mic => "mic",
            InputSource::System => "system",
            InputSource::Mixed => "mixed",
        }
    }

    /// 从字符串解析
    pub fn from_str(s: &str) -> Option<InputSource> {
        match s {
            "mic" => Some(InputSource::Mic),
            "system" => Some(InputSource::System),
            "mixed" => Some(InputSource::Mixed),
            _ => None,
        }
    }
}

/// 混音权重（系统声 / 麦克风），范围 0-1，会在混音前归一化
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixWeights {
    /// 系统声音权重，默认 0.7
    pub system: f32,
    /// 麦克风权重，默认 0.3
    pub mic: f32,
}

impl Default for MixWeights {
    fn default() -> Self {
        Self {
            system: 0.7,
            mic: 0.3,
        }
    }
}

impl MixWeights {
    /// 权重归一化后的有效权重（和为 1）
    pub fn normalized(&self) -> (f32, f32) {
        let sum = (self.system + self.mic).max(f32::EPSILON);
        (self.system / sum, self.mic / sum)
    }
}
