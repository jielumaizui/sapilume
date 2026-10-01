import type { Locale } from '../i18n';
const strings = {
  buildGrantRequired: {
    zh: '能力学习需要单独授权远程模型处理选定的训练资料。',
    en: 'Capability learning needs a separate remote grant for the selected training evidence.',
  },
  buildGrantAction: { zh: '授权能力学习', en: 'Grant capability learning' },
  problemGrantRequired: { zh: '问题分析需要单独授权远程模型处理。', en: 'Problem analysis needs a separate remote model grant.' },
  problemGrantAction: { zh: '授权问题分析', en: 'Grant problem analysis' },
  localExecution: { zh: '能力执行', en: 'Capability execution' },
  localExecutionDescription: {
    zh: '仅对明确选定的本地任务及其来源范围执行能力。',
    en: 'Run a capability only for the selected local task and its exact source scope.',
  },
} as const;
export type CapabilityCopyKey = keyof typeof strings;
export const capabilityText = (key: CapabilityCopyKey, locale: Locale) => strings[key][locale];
