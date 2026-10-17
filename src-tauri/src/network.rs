// 网络可达性探测（Rust 原生网络栈）。
//
// 背景：WebView 内 fetch 探测品牌服务器受 CORS / ATS / WebKit no-cors 支持限制，
// 即使服务端已配置 CORS 头也可能在客户端误报离线。本模块用 reqwest 直接发起请求，
// 无浏览器同源策略约束，只要请求能发出并收到 HTTP 响应即视为网络可达。
use log::{info, warn};
use tauri::command;

/// 品牌服务器可达性探测。
///
/// 参数 url 为品牌服务器根地址（前端 getBrandServerUrl()，已去除尾部斜杠）。
/// 探测 GET {url}/api/about-config/，5 秒超时；不关心 HTTP 状态码
/// （404/500 同样说明 TCP/TLS 已连通，视为 online）。
#[command]
pub async fn probe_brand_server(url: String) -> bool {
    let base = url.trim_end_matches('/');
    let probe_url = format!("{}/api/about-config/", base);
    match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
    {
        Ok(client) => match client.get(&probe_url).send().await {
            Ok(_) => {
                info!("[Network] Rust probe ok: {}", probe_url);
                true
            }
            Err(e) => {
                warn!("[Network] Rust probe failed: {} err={}", probe_url, e);
                false
            }
        },
        Err(e) => {
            warn!("[Network] Rust client build failed: {}", e);
            false
        }
    }
}

/// 拉取远程 JSON 文本（与 updater 同一 reqwest 网络栈）。
///
/// 参数 url 为完整接口地址，timeout_ms 为超时毫秒数。
/// HTTP 非 2xx 返回 Err("HTTP <status>")；网络/超时错误返回 Err(具体原因)。
/// 返回原始响应体文本，由前端负责 JSON 解析与落库。
#[command]
pub async fn fetch_remote_json(url: String, timeout_ms: u64) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| format!("client build failed: {}", e))?;
    let resp = client
        .get(&url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    resp.text()
        .await
        .map_err(|e| format!("read body failed: {}", e))
}
