import type { Locale } from '../../i18n';

export function ModelPurposePreviews({
  disabled,
  locale,
  problem,
  build,
  query,
  question,
}: {
  readonly disabled: boolean;
  readonly locale: Locale;
  readonly problem: () => Promise<void>;
  readonly build: () => Promise<void>;
  readonly query: () => Promise<void>;
  readonly question: () => Promise<void>;
}) {
  return (
    <>
      <button type="button" disabled={disabled} onClick={() => void problem()}>
        {locale === 'zh' ? '测试问题分析（合成内容）' : 'Test problem analysis (synthetic)'}
      </button>
      <button type="button" disabled={disabled} onClick={() => void build()}>
        {locale === 'zh' ? '测试能力构建（合成内容）' : 'Test capability build (synthetic)'}
      </button>
      <button type="button" disabled={disabled} onClick={() => void query()}>
        {locale === 'zh' ? '测试任务查询（合成内容）' : 'Test task query (synthetic)'}
      </button>
      <button type="button" disabled={disabled} onClick={() => void question()}>
        {locale === 'zh' ? '测试复盘提问（合成内容）' : 'Test review question (synthetic)'}
      </button>
    </>
  );
}
