import type { Locale } from '@sapilume/core/user-control-contract';
import type { DecisionSupportEnvelopeResponse, DecisionSupportEnvelopeScopeRequest, P5SettingsResponse } from '@sapilume/core/control-center/judgment-contract';
import { useEffect, useState } from 'react';
import { judgmentClient } from '../../api/judgment-client';
import { commandErrorText } from '../../api/command-error';
import styles from './settings.module.css';

const conservativeScope: DecisionSupportEnvelopeScopeRequest = {
  maxCadence: 'QUIET',
  maxExpressionDepth: 'COMPACT',
  allowAutoActivationWithinEnvelope: false,
  interventionBudgetRevisionRef: 1,
};

export function DecisionSupportEnvelopeSettings({ locale, settings }: { readonly locale: Locale; readonly settings: P5SettingsResponse | null }) {
  const [envelope, setEnvelope] = useState<DecisionSupportEnvelopeResponse>(null);
  const [scope, setScope] = useState<DecisionSupportEnvelopeScopeRequest>(conservativeScope);
  const [expectedText, setExpectedText] = useState('');
  const [typedText, setTypedText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const controller = new AbortController();
    void judgmentClient.decisionSupportEnvelope(controller.signal).then(
      (current) => {
        if (controller.signal.aborted) return;
        setEnvelope(current);
        if (current !== null && current.revokedAtMs === null)
          setScope({
            maxCadence: current.maxCadence,
            maxExpressionDepth: current.maxExpressionDepth,
            allowAutoActivationWithinEnvelope: current.allowAutoActivationWithinEnvelope,
            interventionBudgetRevisionRef: current.interventionBudgetRevisionRef,
          });
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, []);

  const changeScope = (change: Partial<DecisionSupportEnvelopeScopeRequest>) => {
    setScope((current) => ({ ...current, ...change }));
    setExpectedText('');
    setTypedText('');
  };

  const preview = async () => {
    setBusy(true);
    setError(null);
    try {
      setExpectedText(await judgmentClient.decisionSupportApprovalText(scope, locale));
      setTypedText('');
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const approve = async () => {
    if (settings === null || typedText !== expectedText || expectedText === '') return;
    setBusy(true);
    setError(null);
    try {
      setEnvelope(
        await judgmentClient.approveDecisionSupportEnvelope({
          commandId: crypto.randomUUID(),
          approvalText: typedText,
          scope,
          expectedGeneration: envelope?.generation ?? 0,
          expectedP5Revision: settings.p5Revision,
          expectedDecisionSupportRevision: settings.decisionSupportRevision,
        }),
      );
      setExpectedText('');
      setTypedText('');
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (envelope === null || envelope.revokedAtMs !== null) return;
    setBusy(true);
    setError(null);
    try {
      setEnvelope(await judgmentClient.revokeDecisionSupportEnvelope(envelope.generation));
      changeScope(conservativeScope);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const enabled = settings?.p5Enabled === true && settings.decisionSupportEnabled;
  return (
    <section className={styles.languageCard} aria-labelledby="decision-envelope-heading">
      <h2 id="decision-envelope-heading">{locale === 'zh' ? '判断支持自动调节包络' : 'Decision-support automation envelope'}</h2>
      <p>
        {locale === 'zh'
          ? '只允许在这里批准的上限内调整展示节奏或深度，每次只变一项。关闭判断支持始终优先；撤销后立即回到安静、紧凑。'
          : 'Only cadence or depth may change within these limits, one at a time. ' +
            'Turning decision support off always wins; revocation immediately clamps to quiet and compact.'}
      </p>
      <p>
        {envelope?.revokedAtMs === null
          ? locale === 'zh'
            ? `已批准第 ${envelope.generation} 版`
            : `Approved revision ${envelope.generation}`
          : locale === 'zh'
            ? '当前没有有效包络'
            : 'No active envelope'}
      </p>
      <label>
        {locale === 'zh' ? '最高节奏' : 'Maximum cadence'}
        <select
          value={scope.maxCadence}
          disabled={!enabled || busy}
          onChange={(event) => changeScope({ maxCadence: event.target.value as 'QUIET' | 'NORMAL' })}
        >
          <option value="QUIET">QUIET</option>
          <option value="NORMAL">NORMAL</option>
        </select>
      </label>
      <label>
        {locale === 'zh' ? '最深展示' : 'Maximum depth'}
        <select
          value={scope.maxExpressionDepth}
          disabled={!enabled || busy}
          onChange={(event) => changeScope({ maxExpressionDepth: event.target.value as 'COMPACT' | 'EXPANDED' })}
        >
          <option value="COMPACT">COMPACT</option>
          <option value="EXPANDED">EXPANDED</option>
        </select>
      </label>
      <label className={styles.reviewKindToggle}>
        <input
          type="checkbox"
          checked={scope.allowAutoActivationWithinEnvelope}
          disabled={!enabled || busy}
          onChange={(event) => changeScope({ allowAutoActivationWithinEnvelope: event.target.checked })}
        />
        {locale === 'zh' ? '允许包络内自动激活' : 'Allow automatic activation within envelope'}
      </label>
      <button type="button" disabled={!enabled || busy} onClick={() => void preview()}>
        {locale === 'zh' ? '预览精确批准语句' : 'Preview exact approval text'}
      </button>
      {expectedText === '' ? null : (
        <>
          <p>{expectedText}</p>
          <label>
            {locale === 'zh' ? '请亲自输入上述完整语句以批准' : 'Type the complete text above to approve'}
            <textarea value={typedText} disabled={busy} onChange={(event) => setTypedText(event.target.value)} />
          </label>
          <button type="button" disabled={busy || typedText !== expectedText} onClick={() => void approve()}>
            {locale === 'zh' ? '批准此包络' : 'Approve this envelope'}
          </button>
        </>
      )}
      {envelope === null || envelope.revokedAtMs !== null ? null : (
        <button type="button" disabled={busy} onClick={() => void revoke()}>
          {locale === 'zh' ? '撤销包络' : 'Revoke envelope'}
        </button>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
