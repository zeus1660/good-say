//! Audio capture and VAD (Voice Activity Detection) module
//!
//! This module provides:
//! - Audio capture using cpal
//! - Voice Activity Detection using Silero VAD (ort 2.0)
//! - Smoothed VAD with prefill/hangover/onset logic

mod aec;
mod capture;
mod decoder;
mod input_source;
mod silero;
mod stream_router;
mod streaming;
mod streaming_decoder;
mod vad;

#[cfg(target_os = "macos")]
mod system_capture;

pub use aec::NlmsAec;
pub use capture::AudioCapture;
pub use input_source::{InputSource, MixWeights};
#[cfg(target_os = "macos")]
pub use system_capture::{has_screen_capture_permission, SystemCapture};
pub use decoder::{get_audio_info, decode_audio_file, AudioInfo, DecoderError};
pub use silero::SileroVad;
pub use stream_router::{StreamCmd, StreamRouter};
pub use streaming::{
    drain_until_finalize, emit_streaming_text, run_stream_worker, StreamingErrorEvent,
    StreamingTextEvent, StreamingTranscription,
};
pub use streaming_decoder::StreamingDecoder;
pub use vad::{SensitivityLevel, SmoothedVad, VadFrame, VoiceActivityDetector};

/// Sample rate for Whisper (16kHz)
pub const WHISPER_SAMPLE_RATE: usize = 16000;
