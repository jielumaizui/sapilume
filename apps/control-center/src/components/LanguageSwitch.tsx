import type { Locale } from '@sapilume/core/user-control-contract';
import { translate as t } from '../i18n';
import styles from './language-switch.module.css';

export function LanguageSwitch(props: {
  locale: Locale;
  disabled?: boolean;
  onSelect: (locale: Locale) => void;
}) {
  return (
    <div className={styles.switch} role="group" aria-label={t('languageLabel', props.locale)}>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'zh' ? styles.active : undefined}
        onClick={() => props.onSelect('zh')}
      >
        中文
      </button>
      <button
        type="button"
        disabled={props.disabled}
        className={props.locale === 'en' ? styles.active : undefined}
        onClick={() => props.onSelect('en')}
      >
        English
      </button>
    </div>
  );
}
