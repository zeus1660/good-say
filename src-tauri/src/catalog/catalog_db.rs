//! 模型清单本地数据库（rusqlite）
//!
//! 服务端 `GET /api/models/` 下发 → 全量落库（User Data/model_catalog.db）。
//! 客户端启动/刷新时优先从库加载，离线也有缓存；不再依赖内置硬编码清单。

use super::{RemoteModelItem, RemoteQuantVariant};
use crate::paths;
use log::{info, warn};
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};

/// 模型清单数据库路径 (User Data/model_catalog.db)
pub fn catalog_db_path() -> Result<PathBuf, String> {
    Ok(paths::user_data_dir()?.join("model_catalog.db"))
}

fn open_conn_at(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("Failed to open catalog db: {}", e))?;
    init_schema(&conn)?;
    Ok(conn)
}

fn open_conn() -> Result<Connection, String> {
    open_conn_at(&catalog_db_path()?)
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS model_items (
            id           TEXT PRIMARY KEY,
            name         TEXT NOT NULL,
            description  TEXT,
            source       TEXT,
            download_url TEXT,
            file_size    TEXT,
            quantization TEXT,
            logo         TEXT,
            scene_tag    TEXT
        );
        CREATE TABLE IF NOT EXISTS model_variants (
            model_id       TEXT NOT NULL,
            quant          TEXT NOT NULL,
            filename       TEXT NOT NULL,
            size_bytes     INTEGER NOT NULL DEFAULT 0,
            is_recommended INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (model_id, filename)
        );
        -- 通用 KV 配置表：关于/品牌/公告等服务端下发配置原样落库（key 如 about/brand/announcement）
        CREATE TABLE IF NOT EXISTS config_kv (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );",
    )
    .map_err(|e| format!("Failed to init catalog db schema: {}", e))
}

/// 将服务端下发清单全量写入数据库（事务：先清空旧数据，再写入最新清单）
pub fn upsert_all(items: &[RemoteModelItem]) -> Result<(), String> {
    upsert_all_at(&catalog_db_path()?, items)
}

/// 将服务端下发清单全量写入指定数据库（供测试注入临时路径）
pub(super) fn upsert_all_at(
    path: &Path,
    items: &[RemoteModelItem],
) -> Result<(), String> {
    let mut conn = open_conn_at(path)?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("tx begin failed: {}", e))?;
    tx.execute("DELETE FROM model_items", [])
        .map_err(|e| format!("clear model_items failed: {}", e))?;
    tx.execute("DELETE FROM model_variants", [])
        .map_err(|e| format!("clear model_variants failed: {}", e))?;

    for item in items {
        tx.execute(
            "INSERT INTO model_items (id, name, description, source, download_url, file_size, quantization, logo, scene_tag)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                item.id,
                item.name,
                item.description,
                item.source,
                item.download_url,
                item.file_size,
                item.quantization,
                item.logo,
                item.scene_tag,
            ],
        )
        .map_err(|e| format!("insert model_item {} failed: {}", item.id, e))?;

        if let Some(variants) = &item.variants {
            for v in variants {
                tx.execute(
                    "INSERT OR REPLACE INTO model_variants (model_id, quant, filename, size_bytes, is_recommended)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        item.id,
                        v.quantization,
                        v.filename,
                        v.size_bytes,
                        v.is_recommended as i64,
                    ],
                )
                .map_err(|e| format!("insert variant {} failed: {}", v.filename, e))?;
            }
        }
    }

    tx.commit().map_err(|e| format!("tx commit failed: {}", e))?;
    info!("[Catalog] Upserted {} models into local db", items.len());
    Ok(())
}

// ===== 通用 KV 配置（config_kv 表）=====
// 关于/品牌/公告等服务端下发配置：只保留服务端最后一次下发数据，不再有内置硬编码默认值。
// key 约定：about / brand / announcement；value 为服务端下发 JSON 原样字符串。

/// 全量写入配置条目（INSERT OR REPLACE）
pub fn save_config(entries: &[(String, String)]) -> Result<(), String> {
    let mut conn = open_conn()?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("tx begin failed: {}", e))?;
    for (key, value) in entries {
        tx.execute(
            "INSERT OR REPLACE INTO config_kv (key, value) VALUES (?1, ?2)",
            params![key, value],
        )
        .map_err(|e| format!("save config_kv {} failed: {}", key, e))?;
    }
    tx.commit().map_err(|e| format!("tx commit failed: {}", e))?;
    Ok(())
}

/// 读取全部配置条目（无数据返回空列表；数据库异常也返回空列表并告警）
pub fn load_config() -> Vec<(String, String)> {
    let conn = match open_conn() {
        Ok(c) => c,
        Err(e) => {
            warn!("[Catalog] Failed to open config db: {}", e);
            return Vec::new();
        }
    };
    let mut stmt = match conn.prepare("SELECT key, value FROM config_kv ORDER BY key") {
        Ok(s) => s,
        Err(e) => {
            warn!("[Catalog] Failed to prepare config select: {}", e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))) {
        Ok(r) => r,
        Err(e) => {
            warn!("[Catalog] Failed to query config_kv: {}", e);
            return Vec::new();
        }
    };
    let mut out = Vec::new();
    for row in rows.flatten() {
        out.push(row);
    }
    out
}

/// 按 key 读取单条配置（未命中返回 None）
pub fn load_config_key(key: &str) -> Option<String> {
    let conn = open_conn().ok()?;
    let mut stmt = conn
        .prepare("SELECT value FROM config_kv WHERE key = ?1")
        .ok()?;
    stmt.query_row(params![key], |row| row.get(0)).ok()
}

/// 删除指定 key 的配置（keys 为空则清空整表）
pub fn clear_config(keys: &[String]) -> Result<(), String> {
    let mut conn = open_conn()?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("tx begin failed: {}", e))?;
    if keys.is_empty() {
        tx.execute("DELETE FROM config_kv", [])
            .map_err(|e| format!("clear config_kv failed: {}", e))?;
    } else {
        for key in keys {
            tx.execute("DELETE FROM config_kv WHERE key = ?1", params![key])
                .map_err(|e| format!("clear config_kv {} failed: {}", key, e))?;
        }
    }
    tx.commit().map_err(|e| format!("tx commit failed: {}", e))?;
    Ok(())
}

/// 从本地数据库读取全量清单（无数据返回空列表）
pub fn load_all() -> Vec<RemoteModelItem> {
    load_all_at(&catalog_db_path().unwrap_or_default())
}

/// 从指定数据库读取全量清单（供测试注入临时路径）
pub(super) fn load_all_at(path: &Path) -> Vec<RemoteModelItem> {
    let conn = match open_conn_at(path) {
        Ok(c) => c,
        Err(e) => {
            warn!("[Catalog] Failed to open catalog db: {}", e);
            return Vec::new();
        }
    };

    let mut stmt = match conn.prepare(
        "SELECT id, name, description, source, download_url, file_size, quantization, logo, scene_tag
         FROM model_items",
    ) {
        Ok(s) => s,
        Err(e) => {
            warn!("[Catalog] Failed to prepare select: {}", e);
            return Vec::new();
        }
    };

    let mut items: Vec<RemoteModelItem> = Vec::new();
    {
        let rows = match stmt.query_map([], |row| {
            Ok(RemoteModelItem {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                source: row.get(3)?,
                download_url: row.get(4)?,
                download_urls: None,
                file_size: row.get(5)?,
                quantization: row.get(6)?,
                scene_tag: row.get(8)?,
                streaming: None,
                languages: Vec::new(),
                accuracy_score: None,
                speed_score: None,
                variants: None,
                logo: row.get(7)?,
            })
        }) {
            Ok(r) => r,
            Err(e) => {
                warn!("[Catalog] Failed to query models: {}", e);
                return Vec::new();
            }
        };
        for row in rows {
            match row {
                Ok(item) => items.push(item),
                Err(e) => warn!("[Catalog] Failed to read model row: {}", e),
            }
        }
    }
    drop(stmt);

    // 批量读取量化版本
    let mut vstmt = match conn.prepare(
        "SELECT quant, filename, size_bytes, is_recommended
         FROM model_variants WHERE model_id = ?1 ORDER BY rowid",
    ) {
        Ok(s) => s,
        Err(e) => {
            warn!("[Catalog] Failed to prepare variant select: {}", e);
            return items;
        }
    };

    for item in items.iter_mut() {
        let mut vs: Vec<RemoteQuantVariant> = Vec::new();
        match vstmt.query_map(params![item.id], |row| {
            Ok(RemoteQuantVariant {
                quantization: row.get(0)?,
                filename: row.get(1)?,
                size_bytes: row.get(2)?,
                is_recommended: row.get::<_, i64>(3)? != 0,
            })
        }) {
            Ok(rows) => {
                for r in rows.flatten() {
                    vs.push(r);
                }
            }
            Err(e) => warn!("[Catalog] Failed to query variants for {}: {}", item.id, e),
        }
        if !vs.is_empty() {
            item.variants = Some(vs);
        }
    }

    items
}
