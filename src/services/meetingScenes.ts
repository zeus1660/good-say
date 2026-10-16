/**
 * 会议场景预设配置（十三测改动2）
 *
 * 内置四种场景：会议 / 课程 / 讲座 / 其他。
 * 场景影响：
 * - 面板标题（会议→会议同传、课程→课堂实录、讲座→讲座实录、其他→自定义记录）
 * - 报告生成模板与元信息字段（会议：主题/参会人；课程：课程名/讲师；讲座：主题/主讲人；其他：自定义名称/备注）
 * - 报告保存命名与报告库文件夹归类带上场景标识
 *
 * UI 文案通过 i18n key 引用（zh.json / en.json 的 meeting.scenes / meeting.sceneTitle / meeting.sceneMeta）；
 * 报告正文内元信息标签使用中文常量（MEETING_SCENE_META_ZH），与现有「会议主题：」等保持一致。
 */
import type { MeetingSceneType } from '../types';

export interface MeetingSceneMeta {
  value: MeetingSceneType;
  /** i18n key：场景名（下拉选项 / 标签） */
  labelKey: string;
  /** i18n key：场景化面板标题 */
  titleKey: string;
  /** i18n key：元信息字段1标签 */
  field1Key: string;
  /** i18n key：元信息字段2标签 */
  field2Key: string;
  /** 报告生成引导模板（system 提示词）。meeting 场景留空，复用现有 meetingSecretary 预设 */
  promptTemplate: string;
  /** 报告正文元信息中文标签（如 会议主题/参会人员，与 MEETING_SCENE_META_ZH 一致） */
  field1: string;
  field2: string;
}

export const MEETING_SCENES: MeetingSceneMeta[] = [
  {
    value: 'meeting',
    labelKey: 'meeting.scenes.meeting',
    titleKey: 'meeting.sceneTitle.meeting',
    field1Key: 'meeting.sceneMeta.meeting.field1',
    field2Key: 'meeting.sceneMeta.meeting.field2',
    promptTemplate: '',
    field1: '会议主题',
    field2: '参会人员',
  },
  {
    value: 'course',
    labelKey: 'meeting.scenes.course',
    titleKey: 'meeting.sceneTitle.course',
    field1Key: 'meeting.sceneMeta.course.field1',
    field2Key: 'meeting.sceneMeta.course.field2',
    promptTemplate:
      '你是一位专业的课堂记录整理助手。请将以下课堂录音转录内容整理为结构清晰、便于复习的课堂笔记（Markdown）。严格遵循：只做整理，不创作，不补充原内容未提及的信息，不臆测，忠于原意。\n\n请按以下 Markdown 结构输出：\n\n# 课堂笔记\n## 一、课程基本信息\n- 课程名：暂无相关信息\n- 讲师：暂无相关信息\n- 课程时间：暂无相关信息\n- 记录人：暂无相关信息\n\n## 二、课程要点\n\n## 三、重点讲解内容\n\n## 四、课堂互动与提问\n\n## 五、课后任务与待办\n- 任务内容：\n- 负责人：（无则填"待定"）\n- 完成时间：（无则填"未说明"）',
    field1: '课程名',
    field2: '讲师',
  },
  {
    value: 'lecture',
    labelKey: 'meeting.scenes.lecture',
    titleKey: 'meeting.sceneTitle.lecture',
    field1Key: 'meeting.sceneMeta.lecture.field1',
    field2Key: 'meeting.sceneMeta.lecture.field2',
    promptTemplate:
      '你是一位专业的讲座纪要整理助手。请将以下讲座录音转录内容整理为条理清晰的讲座纪要（Markdown）。严格遵循：只做整理，不创作，不补充原内容未提及的信息，不臆测，忠于原意。\n\n请按以下 Markdown 结构输出：\n\n# 讲座纪要\n## 一、讲座基本信息\n- 讲座主题：暂无相关信息\n- 主讲人：暂无相关信息\n- 讲座时间：暂无相关信息\n- 记录人：暂无相关信息\n\n## 二、讲座主旨\n\n## 三、核心观点与论述\n\n## 四、亮点与金句\n\n## 五、听众提问与互动\n\n## 六、总结与启发',
    field1: '讲座主题',
    field2: '主讲人',
  },
  {
    value: 'other',
    labelKey: 'meeting.scenes.other',
    titleKey: 'meeting.sceneTitle.other',
    field1Key: 'meeting.sceneMeta.other.field1',
    field2Key: 'meeting.sceneMeta.other.field2',
    promptTemplate:
      '你是一位专业的记录整理助手。请将以下录音转录内容整理为结构清晰的记录文档（Markdown）。严格遵循：只做整理，不创作，不补充原内容未提及的信息，不臆测，忠于原意。\n\n请按以下 Markdown 结构输出：\n\n# 记录文档\n## 一、基本信息\n- 名称：暂无相关信息\n- 备注：暂无相关信息\n- 时间：暂无相关信息\n- 记录人：暂无相关信息\n\n## 二、内容要点\n\n## 三、重要细节\n\n## 四、结论与后续事项\n- 后续事项：\n- 负责人：（无则填"待定"）\n- 完成时间：（无则填"未说明"）',
    field1: '自定义名称',
    field2: '备注',
  },
];

export const MEETING_SCENE_DEFAULT: MeetingSceneType = 'meeting';

export function getMeetingSceneMeta(scene?: MeetingSceneType): MeetingSceneMeta {
  return MEETING_SCENES.find((s) => s.value === (scene ?? MEETING_SCENE_DEFAULT)) ?? MEETING_SCENES[0];
}

/** 报告正文中使用的元信息中文标签（与现有「会议主题：/参会人员：」风格一致） */
export const MEETING_SCENE_META_ZH: Record<MeetingSceneType, { field1: string; field2: string }> = {
  meeting: { field1: '会议主题', field2: '参会人员' },
  course: { field1: '课程名', field2: '讲师' },
  lecture: { field1: '讲座主题', field2: '主讲人' },
  other: { field1: '自定义名称', field2: '备注' },
};

/** 报告文件名中的场景中文标识（用于 报告_<场景>_时间.md） */
export const MEETING_SCENE_FILE_TAG: Record<MeetingSceneType, string> = {
  meeting: '会议',
  course: '课程',
  lecture: '讲座',
  other: '其他',
};

/** 从报告文件名解析场景标识（失败返回 undefined） */
export function parseSceneFromReportName(name: string): MeetingSceneType | undefined {
  const entries = Object.entries(MEETING_SCENE_FILE_TAG) as [MeetingSceneType, string][];
  for (const [value, tag] of entries) {
    if (name.includes(`_${tag}_`)) return value;
  }
  return undefined;
}

/**
 * 快速同传（十四测改动2）：主页面默认开始方式，不绑定场景配置。
 * - 不选场景不填信息，一键开始；
 * - 面板标题用「同传翻译」；
 * - 报告生成用通用提示词模板；
 * - 结束保存时默认场景「其他」。
 */
export const QUICK_MODE_VALUE = 'quick' as const;
export type MeetingSceneMode = typeof QUICK_MODE_VALUE | MeetingSceneType;

/** 快速同传元信息中文标签（会话信息弹窗 / 报告元信息） */
export const QUICK_META_ZH: { field1: string; field2: string } = { field1: '主题', field2: '备注' };

/** 快速同传通用提示词模板（不区分会议/课程/讲座，通用记录整理） */
export const QUICK_PROMPT_TEMPLATE =
  '你是一位专业的同传记录整理助手。请将以下录音转录内容整理为结构清晰、便于回顾的记录文档（Markdown）。严格遵循：只做整理，不创作，不补充原内容未提及的信息，不臆测，忠于原意。\n\n请按以下 Markdown 结构输出：\n\n# 记录文档\n## 一、基本信息\n- 主题：暂无相关信息\n- 备注：暂无相关信息\n- 时间：暂无相关信息\n- 记录人：暂无相关信息\n\n## 二、内容要点\n\n## 三、重要细节\n\n## 四、结论与后续事项\n- 后续事项：\n- 负责人：（无则填"待定"）\n- 完成时间：（无则填"未说明"）';

/** 场景模式标题 i18n key（quick 用「同传翻译」，其余用各自 sceneTitle） */
export function getSceneTitleKey(mode: MeetingSceneMode): string {
  return mode === QUICK_MODE_VALUE ? 'meeting.sceneTitle.quick' : `meeting.sceneTitle.${mode}`;
}

/** 场景模式报告引导模板（quick 用通用模板；meeting 留空复用 meetingSecretary 预设） */
export function getScenePromptTemplate(mode: MeetingSceneMode): string {
  if (mode === QUICK_MODE_VALUE) return QUICK_PROMPT_TEMPLATE;
  return getMeetingSceneMeta(mode).promptTemplate;
}

/** 场景模式元信息中文标签（quick 用 主题/备注，其余按场景） */
export function getSceneMetaZh(mode: MeetingSceneMode): { field1: string; field2: string } {
  if (mode === QUICK_MODE_VALUE) return QUICK_META_ZH;
  return MEETING_SCENE_META_ZH[mode];
}
