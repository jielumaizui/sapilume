import { Link } from 'react-router';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';
import primitives from '../components/primitives.module.css';
import linkStyles from '../components/link-button.module.css';
import styles from './not-found.module.css';

export function NotFoundPage({ gardenPath }: { gardenPath: string }) {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  return (
    <section className={`${primitives.surfaceCard} ${styles.page}`}>
      <p className={primitives.eyebrow}>404</p>
      <h1>{t('notFoundTitle', locale)}</h1>
      <p>{t('notFoundBody', locale)}</p>
      <Link className={linkStyles.linkButton} to={gardenPath}>
        {t('notFoundHome', locale)}
      </Link>
    </section>
  );
}
