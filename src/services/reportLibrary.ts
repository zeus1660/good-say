/**
 * 报告库两级结构数据层（十三测改动4 + 方案A修复）
 *
 * 存储结构：reportDir/<主题>/报告_<场景>_时间.md
 * - 列表页：以「主题文件夹」为单位（字段：主题名、场景类型、最后生成时间）
 * - 文件夹内页：该主题下多份报告（同主题多次会议自动归入同一文件夹）
 * - 兼容迁移：meeting 根目录下的旧格式报告（meeting_report_*.md）自动归入「未分类」文件夹
 * - 删除走系统回收站（Rust command remove_to_trash，trash crate）
 *
 * 方案A（修复 fs scope 拦截）：Tauri 2 capabilities fs scope 白名单仅含
 * $APPDATA/**，实际报告目录 user_data_dir/GoodSay/User Data/meeting 不在白名单内，
 * plugin-fs 写入/读取被 ScopeError 拒绝。全部文件操作改走 Rust command
 * （report_fs 模块，std::fs 直写，任意合法路径可写）：
 *   - ensure_report_dir(dir?)     确保根目录存在并返回路径
 *   - ensure_topic_folder(dir, folderName)  确保主题文件夹存在
 *   - save_report_file(path, content)       写文件（自动建父目录）
 *   - read_report_file(path)                读文件
 *   - list_report_files(dir)                列目录（name/path/is_dir/size/mtime）
 *   - rename_path(from, to)                 重命名/移动
 */
import { invoke } from '../utils/tauri';
import type { MeetingSceneType } from '../types';
import { MEETING_SCENE_FILE_TAG, parseSceneFromReportName } from './meetingScenes';

export const UNCATEGORIZED = '未分类';
export const PAGE_SIZE = 8;

export interface ReportFolderItem {
  /** 主题文件夹名 */
  name: string;
  /** 文件夹绝对路径 */
  path: string;
  /** 场景标识：取文件夹内最新报告文件名解析，无则 undefined */
  scene?: MeetingSceneType;
  /** 最后生成时间（目录内最新报告 mtime 或文件名时间戳，毫秒） */
  updatedAt: number;
  /** 最后生成时间展示串（YYYY-MM-DD HH:mm） */
  lastModified: string;
  /** 该主题下报告数 */
  reportCount: number;
}

export interface ReportFileItem {
  name: string;
  path: string;
  /** 报告时间戳（文件名 报告_时间.md 解析，失败用 mtime，毫秒） */
  ts: number;
  /** 展示串（YYYY-MM-DD HH:mm） */
  lastModified: string;
  scene?: MeetingSceneType;
}

/** Rust report_fs 返回的目录条目 */
interface ReportFsEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mtime: number;
}

/** 时间戳 → 展示串 */
function fmtTimestamp(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function isLegacyReportName(name: string): boolean {
  return name.endsWith('.md') && name.startsWith('meeting_report_');
}

/** 生成新报告文件名：报告_<场景中文标识>_<YYYYMMDD>_<HHmmss>.md */
export function buildReportFilename(scene: MeetingSceneType, ts: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}`;
  const time = `${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
  const tag = MEETING_SCENE_FILE_TAG[scene] ?? MEETING_SCENE_FILE_TAG.other;
  return `报告_${tag}_${date}_${time}.md`;
}

/** 从 报告_<场景>_<时间>.md 解析时间戳（毫秒），失败返回 null */
export function parseReportTimestamp(name: string): number | null {
  const m = name.match(/^报告_(?:会议|课程|讲座|其他)_(\d{8})_(\d{6})\.md$/);
  if (!m) return null;
  const datePart = m[1];
  const timePart = m[2];
  const dt = new Date(
    Number(datePart.slice(0, 4)),
    Number(datePart.slice(4, 6)) - 1,
    Number(datePart.slice(6, 8)),
    Number(timePart.slice(0, 2)),
    Number(timePart.slice(2, 4)),
    Number(timePart.slice(4, 6)),
  );
  return dt.getTime();
}

/** 确保报告根目录存在；无参数时返回 Rust 默认路径 user_data_dir/meeting */
export async function ensureReportDir(dir?: string): Promise<string> {
  if (dir) {
    return invoke<string>('ensure_report_dir', { dir });
  }
  return invoke<string>('ensure_report_dir');
}

/** 确保主题文件夹存在（reportDir/<主题>/），返回文件夹绝对路径 */
export async function ensureTopicFolder(dir: string, folderName: string): Promise<string> {
  return invoke<string>('ensure_topic_folder', { dir, folderName });
}

/** 列出报告库主题文件夹列表（仅顶层目录） */
export async function listReportFolders(dir: string): Promise<ReportFolderItem[]> {
  const entries = await invoke<ReportFsEntry[]>('list_report_files', { dir });
  const folders: ReportFolderItem[] = [];
  for (const e of entries) {
    // 音频是 meeting 下的专用录音归档目录，不应作为报告主题展示。
    if (!e.is_dir || e.name === '音频') continue;
    const folderPath = `${dir.replace(/\/+$/, '')}/${e.name}`;
    let latest = 0;
    let scene: MeetingSceneType | undefined;
    let reportCount = 0;
    try {
      const files = await invoke<ReportFsEntry[]>('list_report_files', { dir: folderPath });
      for (const f of files) {
        if (f.is_dir) continue;
        if (!f.name.endsWith('.md')) continue;
        reportCount += 1;
        const parsed = parseReportTimestamp(f.name);
        const itemTs = (parsed && parsed > 0 ? parsed : f.mtime) ?? 0;
        if (itemTs > latest) {
          latest = itemTs;
          scene = parseSceneFromReportName(f.name) ?? scene;
        }
      }
    } catch {
      // 文件夹读取失败跳过
    }
    folders.push({ name: e.name, path: folderPath, scene, updatedAt: latest, lastModified: fmtTimestamp(latest), reportCount });
  }
  folders.sort((a, b) => b.updatedAt - a.updatedAt);
  return folders;
}

/** 列出某主题文件夹内报告文件（按时间倒序） */
export async function listReportsInFolder(folderPath: string): Promise<ReportFileItem[]> {
  const entries = await invoke<ReportFsEntry[]>('list_report_files', { dir: folderPath });
  const files: ReportFileItem[] = [];
  for (const e of entries) {
    if (e.is_dir) continue;
    if (!e.name.endsWith('.md')) continue;
    const path = `${folderPath.replace(/\/+$/, '')}/${e.name}`;
    const parsed = parseReportTimestamp(e.name);
    const mtime = (parsed && parsed > 0 ? parsed : e.mtime) ?? 0;
    files.push({
      name: e.name,
      path,
      ts: mtime,
      lastModified: fmtTimestamp(mtime),
      scene: parseSceneFromReportName(e.name),
    });
  }
  files.sort((a, b) => b.ts - a.ts);
  return files;
}

/** 迁移旧报告：meeting 根目录下的旧格式 md 文件归入「未分类」文件夹（幂等） */
export async function migrateLegacyReports(dir: string): Promise<number> {
  const root = dir.replace(/\/+$/, '');
  const entries = await invoke<ReportFsEntry[]>('list_report_files', { dir: root });
  const legacy: { name: string }[] = [];
  for (const e of entries) {
    if (e.is_dir) continue;
    if (isLegacyReportName(e.name)) legacy.push({ name: e.name });
  }
  if (legacy.length === 0) return 0;
  const targetDir = `${root}/${UNCATEGORIZED}`;
  let moved = 0;
  for (const f of legacy) {
    try {
      await invoke('rename_path', { from: `${root}/${f.name}`, to: `${targetDir}/${f.name}` });
      moved += 1;
    } catch (err) {
      console.error(`[reportLibrary] 迁移旧报告失败 ${f.name}: ${err}`);
    }
  }
  return moved;
}

/** 新建主题文件夹并创建一份空白报告（返回空白报告文件路径）。
 * folderName 为归档文件夹名（缺省等于 topic）；seedTopic 为空白报告标题（缺省等于 topic）。 */
export async function createReportFolder(
  dir: string,
  topic: string,
  scene?: MeetingSceneType,
  folderName?: string,
  seedTopic?: string,
): Promise<string> {
  const folder = (folderName ?? topic).trim() || UNCATEGORIZED;
  const folderPath = await ensureTopicFolder(dir, folder);
  const filename = buildReportFilename(scene ?? 'meeting', new Date());
  const filePath = `${folderPath.replace(/\/+$/, '')}/${filename}`;
  const seed = `# ${seedTopic ?? topic}\n\n（空白报告，可点击进入编辑填写内容）\n`;
  await invoke('save_report_file', { path: filePath, content: seed });
  return filePath;
}

/** 重命名主题文件夹（folderPath 为当前文件夹绝对路径，newName 为新主题名） */
export async function renameReportFolder(folderPath: string, newName: string): Promise<string> {
  const normalized = folderPath.replace(/\/+$/, '');
  const parent = normalized.slice(0, normalized.lastIndexOf('/'));
  const to = `${parent}/${newName}`;
  const result = await invoke<string>('rename_path', { from: normalized, to });
  return result ?? to;
}

/** 重命名音频/报告文件（newName 不含扩展名，自动保留原扩展名） */
export async function renameFile(filePath: string, newName: string): Promise<string> {
  const normalized = filePath.replace(/\/+$/, '');
  const dir = normalized.slice(0, normalized.lastIndexOf('/'));
  const extMatch = normalized.match(/\.([^.\\/]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  const base = newName.trim();
  if (!base) throw new Error('文件名为空');
  const finalName = ext && base.toLowerCase().endsWith(`.${ext.toLowerCase()}`) ? base : ext ? `${base}.${ext}` : base;
  const to = `${dir}/${finalName}`;
  const result = await invoke<string>('rename_path', { from: normalized, to });
  return result ?? to;
}

/** 读取报告文件内容 */
export async function readReportFile(filePath: string): Promise<string> {
  return invoke<string>('read_report_file', { path: filePath });
}

/** 删除（移入系统回收站）：调用 Rust command remove_to_trash */
export async function removeToTrash(paths: string[]): Promise<number> {
  if (paths.length === 0) return 0;
  try {
    const removed = await invoke<number>('remove_to_trash', { paths });
    return removed ?? 0;
  } catch (err) {
    console.error(`[reportLibrary] 移入回收站失败: ${err}`);
    throw err;
  }
}

/** 音频文件条目（报告库「音频」视图使用） */
export interface AudioFileItem {
  name: string;
  path: string;
  /** 字节数 */
  size: number;
  /** 修改时间（毫秒） */
  mtime: number;
  /** 展示串（YYYY-MM-DD HH:mm） */
  lastModified: string;
}

/** 递归列出报告存储目录下的音频文件（wav/m4a/mp3 等），按修改时间倒序。
 * 覆盖 meeting 根目录平铺旧音频与「音频/<日期>/」新归档。 */
export async function listAudioFiles(dir: string): Promise<AudioFileItem[]> {
  const entries = await invoke<ReportFsEntry[]>('list_audio_files', { dir });
  return entries.map((e) => ({
    name: e.name,
    path: e.path,
    size: e.size,
    mtime: e.mtime ?? 0,
    lastModified: fmtTimestamp(e.mtime ?? 0),
  }));
}

/** 打开路径：reveal=true 在访达中定位文件；否则打开目录或在访达显示/默认应用打开文件 */
export async function openPath(path: string, reveal = false): Promise<void> {
  await invoke('open_path', { path, reveal });
}
