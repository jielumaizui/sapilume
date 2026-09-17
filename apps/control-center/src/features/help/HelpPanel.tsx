import type { Locale } from '@sapilume/core/user-control-contract';
import primitives from '../../components/primitives.module.css';

type HelpTopic = { title: Record<Locale, string>; body: Record<Locale, string> };

const TOPICS: readonly HelpTopic[] = [
  {
    title: { zh: '安装、打开与六个 Agent', en: 'Install, open, and six Agents' },
    body: {
      zh: [
        '安装后首次打开会显示总控。以后用 sapilume open 打开稳定本机地址，也可收藏地址。',
        'Agents 页分别显示 Claude Code、Codex、OpenClaw、Hermes、OpenCode、Cline 的检测、接入意愿和实际连接状态；',
        '接入不等于授予数据用途。',
      ].join(''),
      en: [
        'The first installation opens Control Center. Later, sapilume open uses its stable local address, which you can bookmark.',
        'Agents shows detection, connection preference, and actual connection separately for Claude Code, Codex, OpenClaw, Hermes, OpenCode, and Cline.',
        'Connecting an Agent does not grant data use.',
      ].join(' '),
    },
  },
  {
    title: { zh: '三个认知空间与模型角色', en: 'Three spaces and model roles' },
    body: {
      zh: [
        '来源库查看原始来源与证据；认知工坊查看提炼与修订过程；认知蜂巢查看当前认知。',
        'LLM 用于解释和问答，Embedding 用于向量检索，Reranker 用于结果重排；',
        '各角色分别配置、测试、激活并授权远程数据用途。',
      ].join(''),
      en: [
        'Sources shows original material and evidence. Workshop shows interpretation and revision work. Hive shows current cognitions.',
        'LLM handles interpretation and answers, Embedding handles vector retrieval, and Reranker orders results.',
        'Configure, test, activate, and authorize remote data use separately for each role.',
      ].join(' '),
    },
  },
  {
    title: { zh: 'Context、采集与数据控制', en: 'Context, capture, and data controls' },
    body: {
      zh: [
        '向 Agent 提供 Context 与采集其对话是不同的数据用途。',
        '停止任务只结束任务协调；撤权阻止之后的新用途；忘记或删除按对应范围清除已保存内容。',
        '关闭 Agent 接入不会替你删除历史。',
      ].join(''),
      en: [
        'Providing Context to an Agent and capturing its conversation are separate data uses.',
        'Stopping a Run ends task coordination. Revoking permission prevents later uses.',
        'Forgetting or deleting removes saved content in the chosen scope. Disconnecting an Agent does not delete its history.',
      ].join(' '),
    },
  },
  {
    title: { zh: '备份、恢复与中立导入', en: 'Backup, restore, and neutral import' },
    body: {
      zh: [
        '完整备份恢复用于同一安装的数据恢复；便携归档只恢复到空目标。恢复前先核对目标和备份。',
        '在“数据与隐私”选择 .md 或 .txt 文件，内容会保存到来源库；',
        '“仅导入”不调用模型，“导入并提炼”需要精确远程授权；',
        '文件中的旧 ID、Agent 名和命令仅当原文保存，不会执行或继承权限。',
      ].join(''),
      en: [
        'A full backup restores an installation; a portable archive restores only into an empty destination.',
        'Check the target and backup before restoring. Choose a .md or .txt file in Data & Privacy; its content is saved to Sources.',
        'Import Only makes no model call; Import and Distill requires exact remote permission.',
        'Old IDs, Agent names, and commands in a file remain text and never execute or grant authority.',
      ].join(' '),
    },
  },
  {
    title: { zh: '升级、修复与卸载', en: 'Upgrade, repair, and uninstall' },
    body: {
      zh: [
        '用 sapilume doctor 查看本机诊断，sapilume repair 修复安装；升级失败时保持原安装与数据并查看诊断。',
        'sapilume uninstall 默认保留用户数据。无法打开总控时可用 sapilume restore --backup FILE 恢复完整备份。',
      ].join(''),
      en: [
        'Use sapilume doctor for local diagnostics and sapilume repair to repair the installation.',
        'If an upgrade fails, keep the previous installation and data and inspect diagnostics.',
        'sapilume uninstall retains user data by default. If Control Center cannot open, use sapilume restore --backup FILE for a full backup.',
      ].join(' '),
    },
  },
  {
    title: { zh: '改进、独立评价与回退', en: 'Improvements, independent evaluation, and rollback' },
    body: {
      zh: [
        '改进页从获准反馈提出候选；训练结果不会自动批准。',
        '你可查看独立验证样本、未知结果、期限与候选差异，明确判断后才批准供新任务使用。',
        '策略到期、输入失效或撤权时会暂停；可重新评价、恢复符合条件的原策略，或回到前一个有效策略。',
      ].join(''),
      en: [
        'Improvements proposes candidates from permitted feedback; training never approves them automatically.',
        'Review independent verification samples, unknown outcomes, expiry, and policy differences before approving use in new Runs.',
        'A policy pauses when its support expires, input becomes unavailable, or permission is revoked.',
        'Reevaluate it, resume an eligible policy, or return to the previous valid one.',
      ].join(' '),
    },
  },
];

const RESET_HELP: Record<'windows' | 'macos', Record<Locale, string>> = {
  windows: {
    zh: 'Windows x64 支持保留数据卸载与空目标便携恢复；完整重置不可用。这些动作不等同于重置。Windows ARM64 不受支持。',
    en: [
      'Windows x64 supports uninstall with data retained and portable restore into an empty target.',
      'Full reset is unavailable. These actions are not a reset. Windows ARM64 is unsupported.',
    ].join(' '),
  },
  macos: {
    zh: 'macOS 的完整重置是单独的维护动作，需要核对精确数据目标；保留数据卸载与空目标恢复都不是重置。',
    en: [
      'Full reset on macOS is a separate maintenance action that requires checking the exact data target.',
      'Uninstall with data retained and restore into an empty target are not reset.',
    ].join(' '),
  },
};

export function HelpPanel({ locale, platform }: { locale: Locale; platform: string }) {
  const resetPlatform = platform === 'win32' || platform === 'windows' ? 'windows' : 'macos';
  return (
    <section className={primitives.surfaceCard} aria-labelledby="offline-help-heading">
      <h2 id="offline-help-heading">{locale === 'zh' ? '离线帮助' : 'Offline help'}</h2>
      <p>{locale === 'zh' ? '帮助随当前版本打包，无需联网。' : 'This help is bundled with the installed version and works offline.'}</p>
      {TOPICS.map((topic) => (
        <details key={topic.title.en}>
          <summary>{topic.title[locale]}</summary>
          <p>{topic.body[locale]}</p>
        </details>
      ))}
      <details>
        <summary>{locale === 'zh' ? '平台与重置' : 'Platform and reset'}</summary>
        <p>{RESET_HELP[resetPlatform][locale]}</p>
      </details>
    </section>
  );
}
