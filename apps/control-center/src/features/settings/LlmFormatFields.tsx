import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t } from '../../i18n';
import type { ModelProfileDraft } from './model-profile-editor';

export function LlmFormatFields({
  locale,
  draft,
  edit,
}: {
  readonly locale: Locale;
  readonly draft: ModelProfileDraft;
  readonly edit: <K extends keyof ModelProfileDraft>(key: K, value: ModelProfileDraft[K]) => void;
}) {
  return (
    <>
      <label>
        <span>{t('settingsModelProtocolLabel', locale)}</span>
        <select
          aria-label={t('settingsModelProtocolLabel', locale)}
          value={draft.adapterKind}
          onChange={(event) => edit('adapterKind', event.target.value as ModelProfileDraft['adapterKind'])}
        >
          <option value="OPENAI_COMPATIBLE">OpenAI Chat Completions</option>
          <option value="OPENAI_RESPONSES">OpenAI Responses</option>
          <option value="ANTHROPIC_MESSAGES">Anthropic Messages</option>
        </select>
      </label>
      <label>
        <span>{t('settingsModelStructuredOutputLabel', locale)}</span>
        <small>{t('settingsModelStructuredOutputHint', locale)}</small>
        <select
          aria-label={t('settingsModelStructuredOutputLabel', locale)}
          value={draft.structuredOutput}
          onChange={(event) => edit('structuredOutput', event.target.value as ModelProfileDraft['structuredOutput'])}
        >
          <option value="json_schema">{t('settingsModelStructuredSchema', locale)}</option>
          <option value="json_object">{t('settingsModelStructuredJson', locale)}</option>
        </select>
      </label>
    </>
  );
}
