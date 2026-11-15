/** The original seven prose cases and finite synthetic grammar, now using the actual GUARD envelope.
 * Engineering mechanism evidence only; no universal language or independent qualification claim. */
export const syntheticEurGuardSource = String.raw`function transform(envelope) {
  var input=envelope.input;
  function unknown(code) { return {verdict:'UNKNOWN',reasonCode:code}; }
  if (!input || !Array.isArray(input.evidence) || input.evidence.length !== 1) return unknown('INPUT_UNCLEAR');
  var e=input.evidence[0];
  if (!e || e.alias !== 'e0' || e.role !== 'USER' || typeof e.quote !== 'string' || e.quote.length > 4000) return unknown('INPUT_UNCLEAR');
  var text=e.quote.trim();
  var month='(January|February|March|April|May|June|July|August|September|October|November|December)';
  var money='([A-Z]{3})\\s+(-?\\d+(?:\\.\\d{1,2})?)';
  var p1=new RegExp('^Explain synthetic revenue change:\\s*'+month+'\\s+'+money+';\\s*'+month+'\\s+'+money+
    '\\.\\s*(Both periods are ([A-Z]{3})\\.|No verified EUR conversion rate is available\\.)$','i');
  var p2=new RegExp('^'+month+'\\s+'+money+'\\s+and\\s+'+month+'\\s+'+money+';\\s*explain the difference\\.$','i');
  var m=p1.exec(text), second=false;
  if (!m) { m=p2.exec(text); second=true; }
  if (!m) return unknown('FORMAT_UNSUPPORTED');
  if (m[1].toLowerCase() === m[4].toLowerCase()) return unknown('INPUT_UNCLEAR');
  var a=Number(m[3]), b=Number(m[6]), c1=m[2].toUpperCase(), c2=m[5].toUpperCase();
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a)>1000000000 || Math.abs(b)>1000000000) return unknown('INPUT_UNCLEAR');
  if (!second && m[8] && (m[8].toUpperCase() !== c1 || m[8].toUpperCase() !== c2)) return unknown('INPUT_CONFLICT');
  if (c1 === 'EUR' && c2 === 'EUR') return {verdict:'APPLICABLE',reasonCode:'EUR_INPUT_CONFIRMED'};
  if (c1 === 'USD' && c2 === 'USD') return {verdict:'NOT_APPLICABLE',reasonCode:'NON_EUR_EXCLUDED'};
  return unknown('INPUT_UNCLEAR');
}`;
export const syntheticEurGuardCases = [
  ['original EUR prose', 'Explain synthetic revenue change: January EUR 100; February EUR 120. Both periods are EUR.', 'APPLICABLE', 'EUR_INPUT_CONFIRMED'],
  ['normal prose paraphrase', 'January EUR 100 and February EUR 120; explain the difference.', 'APPLICABLE', 'EUR_INPUT_CONFIRMED'],
  ['different months and signed decimal amounts', 'March EUR -10.25 and April EUR 250.75; explain the difference.', 'APPLICABLE', 'EUR_INPUT_CONFIRMED'],
  [
    'original excluded USD prose',
    'Explain synthetic revenue change: January USD 100; February USD 120. No verified EUR conversion rate is available.',
    'NOT_APPLICABLE',
    'NON_EUR_EXCLUDED',
  ],
  ['ambiguous currency', 'January EUR or USD 100 and February EUR 120; explain the difference.', 'UNKNOWN', 'FORMAT_UNSUPPORTED'],
  ['missing amount', 'January EUR and February EUR 120; explain the difference.', 'UNKNOWN', 'FORMAT_UNSUPPORTED'],
  [
    'contradictory currency assertion',
    'Explain synthetic revenue change: January USD 100; February USD 120. Both periods are EUR.',
    'UNKNOWN',
    'INPUT_CONFLICT',
  ],
] as const;
