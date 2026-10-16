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
