export const COGNITION_ACTION_STRINGS = {
  cognitionActionsLabel: { zh: '认知操作', en: 'Cognition actions' },
  cognitionCorrect: { zh: '更正', en: 'Correct' },
  cognitionForget: { zh: '遗忘', en: 'Forget' },
  cognitionCorrectTitle: { zh: '更正认知', en: 'Correct cognition' },
  cognitionCorrectionLabel: { zh: '更正后的表述', en: 'Corrected statement' },
  cognitionCorrectionPlaceholder: { zh: '输入新的准确表述', en: 'Enter the corrected statement' },
  cognitionForgetTitle: { zh: '遗忘这条认知', en: 'Forget this cognition' },
  cognitionForgetConfirm: {
    zh: '这会撤回这条认知及其后续可用性，但不会删除原始来源或证据。',
    en: 'This withdraws this cognition from future use; it does not delete its original source or evidence.',
  },
  cognitionActionConfirm: { zh: '确认操作', en: 'Confirm action' },
  cognitionActionCancel: { zh: '取消', en: 'Cancel' },
  cognitionForgetConfirmButton: { zh: '确认遗忘', en: 'Confirm forget' },
  cognitionForgetCommandText: { zh: '撤回这条认知。', en: 'Withdraw this cognition.' },
  cognitionActionProcessing: { zh: '操作仍在处理中。', en: 'The action is still processing.' },
  cognitionObservationPausedHidden: {
    zh: '页面在后台，已暂停状态检查；返回此页后会继续。',
    en: 'Status checks pause while this page is in the background and resume when you return.',
  },
  cognitionObservationPausedManual: {
    zh: '操作仍由 Core 持久处理；自动检查已暂停，你可以手动复查。',
    en: 'Core still owns the durable operation. Automatic checks paused; you can recheck manually.',
  },
  cognitionObservationRecheck: { zh: '重新检查状态', en: 'Recheck status' },
  cognitionActionSaved: { zh: '认知已更新。', en: 'The cognition was updated.' },
  cognitionReplayConflict: {
    zh: '本次输入与原命令不同，尚未提交。正在查询原命令的结果。',
    en: 'This input differs from the original command and was not submitted. Checking the original result.',
  },
  cognitionOriginalReceipt: {
    zh: '以下是原命令的结果。本次输入尚未提交，请检查后再次确认。',
    en: 'This is the original command result. Your current input has not been submitted; review it before confirming again.',
  },
  cognitionOriginalCompleted: { zh: '原命令已完成。', en: 'The original command completed.' },
  cognitionActionReconfirmationRequired: {
    zh: '此命令来自先前的浏览器会话或已恢复的数据代际。请检查后重新确认。',
    en: 'This command belongs to an earlier browser session or restored data generation. Review it before confirming again.',
  },
  cognitionForgotten: {
    zh: '这条认知已撤回；原始来源和证据仍被保留。',
    en: 'This cognition was withdrawn; its original source and evidence remain.',
  },
  cognitionActionNotApplied: { zh: '这项操作没有被应用。', en: 'This action was not applied.' },
} as const;
