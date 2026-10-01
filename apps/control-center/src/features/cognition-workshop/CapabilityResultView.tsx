import { resultValueAtPointer, type ResultViewSpec, type ProblemSourceRef } from '@sapilume/core/control-center/capability-contract';
import { useState } from 'react';
import type { Locale } from '../../i18n';
import { useInspector } from '../../inspector/InspectorProvider';
import styles from './capability-result-view.module.css';

type Component = ResultViewSpec['components'][number];
const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined ? '—' : JSON.stringify(value));

function ResultComponent({
  component,
  output,
  evidenceRefs,
  locale,
}: {
  readonly component: Component;
  readonly output: unknown;
  readonly evidenceRefs: readonly ProblemSourceRef[];
  readonly locale: Locale;
}) {
  const { openInspector } = useInspector();
  const [page, setPage] = useState(0);
  const selected = component.kind === 'card' ? null : resultValueAtPointer(output, component.path);
  const rows = Array.isArray(selected) ? selected : [];
  const visible = rows.slice(page * 50, (page + 1) * 50);
  const pagination =
    rows.length <= 50 ? null : (
      <nav className={styles.actions} aria-label={`${component.title} · ${locale === 'zh' ? '分页' : 'pages'}`}>
        <button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)}>
          {locale === 'zh' ? '上一页' : 'Previous'}
        </button>
        <span aria-live="polite">
          {page + 1} / {Math.ceil(rows.length / 50)}
        </span>
        <button type="button" disabled={(page + 1) * 50 >= rows.length} onClick={() => setPage((value) => value + 1)}>
          {locale === 'zh' ? '下一页' : 'Next'}
        </button>
      </nav>
    );
  return (
    <section className={styles.component} aria-label={component.title}>
      <h4>{component.title}</h4>
      {component.kind === 'card' ? (
        <dl>
          {component.fields.map(({ label, path }) => (
            <div key={path}>
              <dt>{label}</dt>
              <dd>{text(resultValueAtPointer(output, path))}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {component.kind === 'question' ? <p>{text(selected)}</p> : null}
      {component.kind === 'table' ? (
        <div className={styles.table} tabIndex={0} role="region" aria-label={component.title}>
          <table>
            <caption>{component.title}</caption>
            <thead>
              <tr>
                {component.columns.map(({ label, path }) => (
                  <th key={path} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((row, ordinal) => (
                <tr key={page * 50 + ordinal}>
                  {component.columns.map(({ path }) => (
                    <td key={path}>{text(resultValueAtPointer(row, path))}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {component.kind === 'timeline' ? (
        <ol>
          {visible.map((row, ordinal) => (
            <li key={page * 50 + ordinal}>
              <time>{text(resultValueAtPointer(row, component.timePath))}</time>
              <p>{text(resultValueAtPointer(row, component.textPath))}</p>
            </li>
          ))}
        </ol>
      ) : null}
      {component.kind === 'evidence' ? (
        <ul>
          {visible.map((alias, ordinal) => {
            const index = typeof alias === 'string' && /^e[0-9]{1,2}$/u.test(alias) ? Number(alias.slice(1)) : -1;
            const ref = evidenceRefs[index];
            return ref === undefined ? null : (
              <li key={page * 50 + ordinal}>
                <button
                  type="button"
                  onClick={(event) => openInspector({ kind: 'source', id: ref.sourceId, evidenceSpanId: ref.evidenceSpanId }, event.currentTarget)}
                >
                  {locale === 'zh' ? `证据 ${index + 1}` : `Evidence ${index + 1}`} · {String(alias)}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {pagination}
    </section>
  );
}

export function CapabilityResultView({
  view,
  output,
  evidenceRefs,
  locale,
}: {
  readonly view: ResultViewSpec;
  readonly output: unknown;
  readonly evidenceRefs: readonly ProblemSourceRef[];
  readonly locale: Locale;
}) {
  return (
    <div className={styles.view}>
      {view.components.map((component, index) => (
        <ResultComponent key={index} component={component} output={output} evidenceRefs={evidenceRefs} locale={locale} />
      ))}
    </div>
  );
}
