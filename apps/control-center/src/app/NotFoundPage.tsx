import { Link } from 'react-router';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';

export function NotFoundPage() {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  return (
    <section className="surface-card not-found">
      <p className="eyebrow">404</p>
      <h1>{t('notFoundTitle', locale)}</h1>
      <p>{t('notFoundBody', locale)}</p>
      <Link className="button-link" to="/">
        {t('notFoundHome', locale)}
      </Link>
    </section>
  );
}
