import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t } from '../i18n';

export function LanguageSwitch(props: {
  locale: Locale;
  disabled?: boolean;
  onSelect: (locale: Locale) => void;
}) {
  return (
    <div className="language-switch" role="group" aria-label={t('languageLabel', props.locale)}>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'zh' ? 'active' : ''}
        onClick={() => props.onSelect('zh')}
      >
        中文
      </button>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'en' ? 'active' : ''}
        onClick={() => props.onSelect('en')}
      >
        English
      </button>
    </div>
  );
}
