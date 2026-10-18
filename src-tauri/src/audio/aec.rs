//! AEC - Acoustic Echo Cancellation (NLMS 自适应回声消除)
//!
//! 场景：mixed 模式下扬声器外放系统声音，麦克风会拾取扬声器回授，
//! 导致混音轨变脏、识别灵敏度下降。
//!
//! 原理：以系统声音轨为参考信号 x(n)，用自适应 FIR 滤波器估计
//! 麦克风轨中的回声分量 ŷ(n)，输出 e(n) = d(n) - ŷ(n) 即纯近端语音。
//! 采用归一化最小均方（NLMS）算法，带 double-talk 冻结保护。

/// NLMS 自适应回声消除器（纯 Rust，无外部依赖）
///
/// 支持任意帧长（逐样本处理），参考帧需与麦克风帧对齐（同为 16kHz 单声道）。
pub struct NlmsAec {
    /// 滤波器权重
    taps: Vec<f32>,
    /// 参考信号延迟线（长度 = 滤波器阶数 + 帧长）
    ref_buf: Vec<f32>,
    /// 滤波器阶数（对应回声尾部时长）
    filter_len: usize,
    /// 自适应步长
    mu: f32,
    /// 归一化防除零
    eps: f32,
    /// double-talk 冻结阈值：e 能量 / d 能量 超过该值且 d 有能量 → 冻结更新
    dtx_ratio: f32,
    /// 近端语音判定能量门限（避免静音时噪声驱动滤波器发散）
    dtx_floor: f32,
}

impl NlmsAec {
    /// sample_rate: 采样率（本项目 16000）
    /// filter_ms: 回声尾部长度（毫秒），扬声器-麦克风近距离一般 100~200ms 足够
    pub fn new(sample_rate: u32, filter_ms: u32) -> Self {
        let filter_len = (sample_rate as usize) * (filter_ms as usize) / 1000;
        Self {
            taps: vec![0.0; filter_len],
            ref_buf: vec![0.0; filter_len],
            filter_len,
            mu: 0.02,
            eps: 1e-6,
            dtx_ratio: 0.8,
            dtx_floor: 1e-4,
        }
    }

    /// 处理一帧：输入麦克风帧 mic（含回声 + 近端语音）与参考帧 reference（系统声音轨），
    /// 返回消除回声后的近端语音（写入 out）。
    pub fn process(&mut self, mic: &[f32], reference: &[f32], out: &mut Vec<f32>) {
        debug_assert_eq!(mic.len(), reference.len());
        out.clear();

        let frame_len = mic.len();
        // 保留最近 filter_len 个参考历史，再追加当前参考帧 → 延迟线长度 = filter_len + frame_len
        if self.ref_buf.len() > self.filter_len {
            let drop = self.ref_buf.len() - self.filter_len;
            self.ref_buf.drain(..drop);
        }
        self.ref_buf.extend_from_slice(reference);

        // 帧级 double-talk / 静音判定（整帧统一决策）：
        // 麦克风能量低于静音门限，或远超参考信号能量（近端语音主导）→ 冻结更新
        let ref_energy: f32 = reference.iter().map(|s| s * s).sum::<f32>() + self.eps;
        let mic_frame_energy: f32 = mic.iter().map(|s| s * s).sum::<f32>();
        let frozen = mic_frame_energy < self.dtx_floor * frame_len as f32
            || mic_frame_energy > self.dtx_ratio * ref_energy;

        // 逐样本 NLMS
        for i in 0..frame_len {
            let d = mic[i];
            // 因果参考窗口：当前输出样本之前的 filter_len 个参考样本
            let x = &self.ref_buf[i..i + self.filter_len];

            // 滤波器输出（估计回声）
            let mut y = 0.0f32;
            for k in 0..self.filter_len {
                y += self.taps[k] * x[k];
            }
            let e = d - y;

            // 归一化更新（带 double-talk 冻结）
            let mut x2 = self.eps;
            for k in 0..self.filter_len {
                x2 += x[k] * x[k];
            }
            if !frozen {
                let g = self.mu * e / x2;
                for k in 0..self.filter_len {
                    self.taps[k] += g * x[k];
                }
            }

            out.push(e);
        }
    }

    /// 重置滤波器（切换输入源/会话时调用）
    pub fn reset(&mut self) {
        self.taps.fill(0.0);
        self.ref_buf.fill(0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aec_converges_on_static_echo_path() {
        let mut aec = NlmsAec::new(16000, 100);
        let frame_len = 512;
        // 模拟固定回声路径：回声 = 参考信号延迟 32 样本 * 0.5
        let mut ref_history: Vec<f32> = vec![0.0; 64];
        let mut total_err = 0.0f32;
        let mut count = 0usize;

        // 用正弦参考跑 200 帧，观察误差是否收敛
        for f in 0..200 {
            let mut mic: Vec<f32> = Vec::with_capacity(frame_len);
            let mut reference: Vec<f32> = Vec::with_capacity(frame_len);
            for i in 0..frame_len {
                let n = f * frame_len + i;
                let x = (n as f32 * 0.05).sin() * 0.5;
                reference.push(x);
                // 回声：32 样本前的参考 * 0.5
                let echo = ref_history[(i + 32) % ref_history.len()] * 0.5;
                mic.push(echo + (n as f32 * 0.011).sin() * 0.2); // 近端语音
            }
            ref_history = reference.clone();
            let mut out = Vec::new();
            aec.process(&mic, &reference, &mut out);
            if f > 150 {
                total_err += out.iter().map(|&e| e * e).sum::<f32>();
                count += frame_len;
            }
        }
        // 收敛后残差应远小于回声能量（回声 RMS 0.35 → 残差 RMS 应明显更小）
        let rms = (total_err / count as f32).sqrt();
        assert!(rms < 0.15, "AEC residual RMS too high: {rms}");
    }
}
