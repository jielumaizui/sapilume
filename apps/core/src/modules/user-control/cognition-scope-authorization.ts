/**
 * A scope expansion is a user-control decision, never a model inference.
 * This recognises an explicit, affirmative user declaration in the original
 * command while rejecting negated or attributed text.  Browser's dedicated
 * confirmed dialog is represented separately by the caller; it is not
 * inferred from a request shape.
 */
export function userTextAuthorizesUserGlobalScope(commandText: string): boolean {
  const text = commandText.normalize('NFC').trim().replaceAll(/\s+/gu, ' ').toLocaleLowerCase();
  if (text.length === 0 || containsNegatedOrQuotedGlobalScope(text)) return false;
  return hasExplicitChineseGlobalDirective(text) || hasExplicitEnglishGlobalDirective(text);
}

function containsNegatedOrQuotedGlobalScope(text: string): boolean {
  return [
    /(?:不要|别|勿|禁止|不应|不能).{0,24}(?:所有项目|全部项目|每个项目|跨项目|以后所有任务)/u,
    /(?:有人说|他说|她说|他们说|引用|转述).{0,24}(?:所有项目|全部项目|每个项目|跨项目|以后所有任务)/u,
    /\b(?:do not|don't|never|avoid|not)\b.{0,48}\b(?:all projects|every project|across projects|future tasks)\b/u,
    /\b(?:someone|he|she|they)\s+(?:said|says|wrote|quoted)\b.{0,64}\b(?:all projects|every project|across projects|future tasks)\b/u,
  ].some((pattern) => pattern.test(text));
}

function hasExplicitChineseGlobalDirective(text: string): boolean {
  const globalTarget = '(?:所有项目|全部项目|每个项目|跨项目|以后所有任务)';
  const directive = '(?:都|一律|统一|适用|使用|遵守|执行|记住|按此)';
  const userIntent = '(?:我(?:希望|要求|要)|请|从现在起|以后|今后)';
  return new RegExp(`${userIntent}.{0,24}${globalTarget}.{0,24}${directive}`, 'u').test(text)
    || new RegExp(`${globalTarget}.{0,24}${directive}`, 'u').test(text);
}

function hasExplicitEnglishGlobalDirective(text: string): boolean {
  const globalTarget = '(?:all projects|every project|across projects|all future tasks|future tasks)';
  const directive = '(?:use|apply|follow|enforce|remember|keep)';
  return new RegExp(`\\b(?:from now on|going forward|please|i want|i need)\\b.{0,64}\\b${globalTarget}\\b.{0,48}\\b${directive}\\b`, 'u').test(text)
    || new RegExp(`\\b${directive}\\b.{0,64}\\b${globalTarget}\\b`, 'u').test(text);
}
