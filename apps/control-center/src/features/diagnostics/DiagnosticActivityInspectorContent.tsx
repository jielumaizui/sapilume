import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';

type DiagnosticActivity = ControlCenterSession['diagnostics']['recentActivity'][number];

export function DiagnosticActivityInspectorContent({ activity, locale }: { activity: DiagnosticActivity; locale: Locale }) {
  return (
    <div className={inspector.stack}>
      <section>
        <p className={primitives.eyebrow}>{t('activitySummaryTitle', locale)}</p>
        <p>{activity.summary}</p>
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('technicalDetailsTitle', locale)}</p>
        <dl className={inspector.factList}>
          <div>
            <dt>{t('activityKindLabel', locale)}</dt>
            <dd>
              <code>{activity.kind}</code>
            </dd>
          </div>
          <div>
            <dt>{t('activityTimeLabel', locale)}</dt>
            <dd>{new Date(activity.createdAtMs).toLocaleString(locale)}</dd>
          </div>
          <div>
            <dt>ID</dt>
            <dd>
              <code>{activity.entryId}</code>
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
