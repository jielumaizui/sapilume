import type { ActionExecution, CapabilityStatus } from '@sapilume/core/control-center/capability-contract';
import type { Locale } from '../../i18n';

const states: Record<ActionExecution['state'], { zh: string; en: string }> = {
  ACCEPTED: {
    zh: '请求已接受，所选方法的适用性将在执行前检查',
    en: 'Request accepted; the selected method will be checked for applicability before execution',
  },
  RUNNING: { zh: '分析中', en: 'Analyzing' },
  WAITING_OBSERVATION: { zh: '等待补充观察', en: 'Waiting for an observation' },
  SUCCEEDED: { zh: '分析已生成', en: 'Analysis ready' },
  FAILED: { zh: '暂不可用', en: 'Unavailable' },
  CANCELLED: { zh: '已停止', en: 'Stopped' },
  INVALIDATED: { zh: '输入或权限已失效', en: 'Input or permission changed' },
  INTERRUPTED_UNKNOWN: { zh: '调用已发送，结果未知', en: 'Call sent; result unknown' },
};
export const executionStateLabel = (state: ActionExecution['state'], locale: Locale) => states[state][locale];
export const executionIsActive = (state: ActionExecution['state']) => ['ACCEPTED', 'RUNNING'].includes(state);
export const problemNodeLabels: Record<CapabilityStatus['steps'][number]['kind'], { zh: string; en: string }> = {
  read_evidence: { zh: '读取证据', en: 'Read evidence' },
  select_context: { zh: '选择认知', en: 'Select context' },
  infer: { zh: '生成分析', en: 'Analyze' },
  request_observation: { zh: '请求观察', en: 'Request observation' },
  infer_once: { zh: '结合补充观察', en: 'Use the observation' },
  compute: { zh: '执行计算', en: 'Compute' },
  invoke_capability: { zh: '调用方法', en: 'Invoke method' },
  emit_result: { zh: '保存结果', en: 'Save result' },
  unavailable: { zh: '步骤定义不可用', en: 'Step definition unavailable' },
};

const failureLabels: Record<string, { zh: string; en: string }> = {
  METHOD_NOT_APPLICABLE: {
    zh: '所选方法不适用于本次输入，已停止继续执行该方法。请核对方法范围与输入。',
    en: 'The selected method does not apply to this input; no further method steps will run. Review its scope and the input.',
  },
  METHOD_APPLICABILITY_UNKNOWN: {
    zh: '目前无法判断所选方法是否适用于本次输入，已停止继续执行该方法。请核对适用条件与证据。',
    en: 'It is currently unclear whether the selected method applies to this input; no further method steps will run. Review its conditions and evidence.',
  },
  PROBLEM_ANALYSIS_PROFILE_REQUIRED: { zh: '请在设置中配置并激活问题分析模型。', en: 'Configure and activate a problem analysis model in Settings.' },
  PROBLEM_ANALYSIS_PERMISSION_REQUIRED: {
    zh: '此模型尚未获准处理问题分析内容，请在设置中授权。',
    en: 'Allow this model to process problem analysis content in Settings.',
  },
  ACTION_INPUT_OR_PERMISSION_INVALIDATED: {
    zh: '本次输入或授权已改变，请检查证据后重新分析。',
    en: 'The input or permission changed. Review the evidence before analyzing again.',
  },
  ACTION_INPUT_INVALIDATED: { zh: '本次证据已失效，请检查来源。', en: 'The evidence is no longer available. Review its Source.' },
};
export const problemFailureLabel = (code: string, locale: Locale) =>
  failureLabels[code]?.[locale] ??
  (locale === 'zh'
    ? '本次分析暂不可用。检查模型配置与证据后，可以开始新分析。'
    : 'This analysis is unavailable. Check the model configuration and evidence before starting another analysis.');
