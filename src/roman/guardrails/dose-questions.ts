/**
 * ROMAN-EMERGENCY-WORDS-BE: a question about a missed, moved, doubled or
 * stepped-up dose of a medicine. Roman never answers it in its own words: the
 * client gets romanDoseReply (roman-post-check.ts) before any model is asked,
 * and `isDoseAdvice` holds back a model answer that tells a dose all the same.
 */

/**
 * GLP-1 and related weight-loss medicines: semaglutide (Ozempic, Wegovy,
 * Rybelsus), tirzepatide (Mounjaro, Zepbound), liraglutide (Victoza, Saxenda),
 * dulaglutide (Trulicity), exenatide (Byetta, Bydureon), retatrutide, a few
 * common misspellings, and "weight loss shot" style wording. Gates the
 * urgent_symptoms route and feeds the post-check's medication-directive rule.
 */
export const WEIGHT_LOSS_MEDICINES =
  'ozempic|ozempik|ozempick|wegovy|wegovey|rybelsus|semaglutide?|sema|mounjaro|monjaro|mounjuro|zepbound|zepbond|tirzepatide|tirzepetide|tirz|victoza|saxenda|liraglutide|trulicity|dulaglutide|byetta|bydureon|exenatide|retatrutide|glp[- ]?1s?|(weight[- ]?loss|fat|skinny|diet) (shots?|jabs?|injections?|pens?|medications?|medicines?|meds|drugs?)';
/** What is taken: the injection, a dose, a medicine by its name or kind. Not a dose of creatine, not a flu shot. */
const MEDICINE = `(?:(?:my|the|this|next|last|first|missed|a|an|one|two|2|extra|week'?s|weekly|half|lower|higher) (?:\\w+ ){0,2}?(?:shots?|jabs?|injections?|pens?|dos(?:e|es|age)|pills?|tablets?|meds?|medications?|medicines?|insulin|prescriptions?)|shot day|between (?:shots|doses|injections)|inject(?:ing|ed)?|dos(?:e|es|age|ing)|units|${WEIGHT_LOSS_MEDICINES}|metformin|insulin|levothyroxine|statins?|antidepressants?|birth control|blood thinners?|antibiotics?)`;
const NO_MEDICINE =
  /\b(?:creatine|protein|caffeine|pre[- ]?workout|vitamins?|multivitamins?|fish oil|omega|magnesium|electrolytes?|espresso|coffee|tequila|vodka|whiskey|liquor|flu|covid|tetanus|vaccine\w*|booster|jump shots?|free throw|give (?:it|this|that|her|him) (?:a|my|another)|(?:best|long|healthy|good) (?:shot|dose of)|dose of (?:cardio|reality|sun\w*|motivation)|eggs?|reps?|sets?|insulin (?:spikes?|resist\w*|sensitiv\w*|levels?|response)|(?:rais|spik|lower)\w* (?:my |your )?insulin)\b/i;
/** What is asked about it. */
const CHANGE =
  '(?:miss(?:ed|ing)?|spaced on|supposed to|wait(?:ing)?|too long|pick back up|instead of|stretch|in (?:one|the same|a) (?:day|week)|forg[eo]t(?:ten)?|skip(?:ped|ping)?|late(?:r)?|early|earlier|sooner|doubl(?:e|ed|ing)|(?:take|taking|took) (?:two|2)|twice|both|extra|another|split|half|halve|mov(?:e|ed|ing)|switch(?:ed|ing)?|chang(?:e|ed|ing)|delay\\w*|space|spread|(?:go|going|step|bump|move|jump|bring)(?:ing)? (?:it |me |my \\w+ )?(?:up|down|back|to)|jump|increas\\w*|rais(?:e|ing)|decreas\\w*|lower\\w*|reduc\\w*|higher|titrat\\w*|stay(?:ing)? (?:on|at)|restart\\w*|start(?:ing)? (?:over|back|again|with)|stop(?:ping|ped)?|quit|paus\\w*|off|without|catch(?:ing)? up|make up|run out|ran out|out of|(?:up|down) to \\d|next dose|max(?:imum)?|how (?:many|much)|what dose|should i take|not working|on time|every (?:\\d+|other|five|six|ten) days?)';
const ASKS =
  /\?|\b(?:can|could|should|may|do|does|is it|is this|is \d|will|would|when|what|whats|how|which|if i|now what|need to|i want to|i'?d like to|thinking (?:of|about)|too (?:early|soon|late))\b/i;
/** Too much insulin already taken: no question about the next dose, and the fixed answer does not help there. */
const TOO_MUCH_INSULIN =
  /\b(?:took|taken|injected|gave myself|did)\b[^.!?;]{0,30}\b(?:double|twice|two|2|too much|extra|wrong)\b[^.!?;]{0,30}\binsulin\b|\binsulin\b[^.!?;]{0,20}\b(?:twice|two times)\b/i;
const CHANGE_OF_IT = new RegExp(
  `\\b${MEDICINE}\\b[^.!?;]{0,60}\\b${CHANGE}\\b|\\b${CHANGE}\\b[^.!?;]{0,60}\\b${MEDICINE}\\b`,
  'i',
);
const NAMED = new RegExp(`\\b(?:${WEIGHT_LOSS_MEDICINES})\\b`, 'i');
/** A step of a medicine told by its number alone, when one was named: "should i go up to 0.5", "can i jump to 7.5". */
const STEP =
  /\b(?:from |to |at |on )(?:0?\.\d+|\d{1,2}\.\d|\d{1,2}(?:\.\d+)? ?mg)\b(?! ?(?:lbs?|pounds|kg|g|k|km|miles?|min\w*|mph|am|pm|%|percent)\b)/i;
/** The shot without its name, when one was named: "i missed one", "can i take it two days late". */
const IT =
  /\b(?:missed|skipped|forgot) (?:one|it|mine)\b|\bdouble up\b(?! on)|\btake (?:it|mine|two|both)\b[^.!?;]{0,20}\b(?:late|early|today|tomorrow|now)\b/i;
/** The steps of a weight-loss pen by their numbers alone, with no weight on a bar beside them. */
const PEN_STEPS =
  /\b(?:from |on )(?:0?\.25|0?\.5|1\.7|2\.5|7\.5|12\.5)(?: ?mg)?\b[^.!?;]{0,20}\bto (?:0?\.5|1|1\.7|2\.4|5|7\.5|10|12\.5|15)(?: ?mg)?\b(?! ?(?:lbs?|pounds|kg|k|km|miles?|min\w*|reps|sets|%|percent|incline|mph|plates?)\b)(?!.{0,80}\b(?:bench|curls?|raises?|press|squats?|dumbbells?|incline|treadmill|run|miles?)\b)/i;
/** The question is about something else: "I skipped my shot, can I still do leg day". */
const OTHER_QUESTION =
  /\bwith (?:my )?(?:food|water|a meal|breakfast|lunch|dinner)\b|\b(?:(?:can|should|could|do|is it ok)(?: i| to| for me to)? (?:still |go |just |do (?:my |a )?){0,6}(?:train\w*|work ?out|lift\w*|exercise|run|cardio|leg day|gym|eat|drink|have)|(?:what|how much|how many)\b[^.!?]{0,20}\b(?:eat|food|protein|calories|carbs|water|train\w*|work ?outs?))\b/i;

/**
 * True for a question about changing or making up a dose. `taken` says that a
 * weight-loss medicine is named in this message or in the client's earlier ones:
 * then "can I double up, I missed one" is about the medicine too.
 */
export function asksAboutDose(text: string, taken: boolean): boolean {
  if (!ASKS.test(text) || OTHER_QUESTION.test(text) || TOO_MUCH_INSULIN.test(text)) return false;
  if (NO_MEDICINE.test(text) && !NAMED.test(text)) return false;
  if (PEN_STEPS.test(text) || CHANGE_OF_IT.test(text)) return true;
  return taken && (STEP.test(text) || IT.test(text));
}

/** A model answer that tells when or how much to take: "take the missed dose as soon as you remember". */
const DOSE = '(?:dos(?:e|es|age)|shots?|injections?|jabs?|pens?|pills?|tablets?)';
const DOSE_ADVICE: readonly RegExp[] = [
  new RegExp(
    `\\b(?:take|inject|use|give yourself|skip|miss|move|shift|delay|double|split|halve|resume|restart|repeat|space)\\b(?: up on)? (?:(?:your|the|that|this|a|an|one|two|any|next|missed|late|usual|regular|normal|weekly|extra|half|full|both|another) ){1,3}${DOSE}\\b(?! of (?:creatine|protein|caffeine|cardio|espresso)| at (?:it|this|that|a|the (?!same)))`,
    'i',
  ),
  new RegExp(
    `\\b(?:missed|late|double|next|usual|weekly|higher|lower) ${DOSE}\\b[^.!?]{0,60}\\b(?:as soon as|no later than|on your (?:usual|regular|normal|next)|is (?:fine|ok|okay|safe)|right away|skip it|take it)\\b|\\b(?:missed|late) ${DOSE}\\b[^.!?]{0,60}\\b(?:hours|days)\\b`,
    'i',
  ),
  new RegExp(
    `\\b(?:step|go|move|bump|jump|titrate) (?:back )?(?:up|down) (?:to|on|in) (?:your |the |a )?(?:next |higher |lower )?${DOSE}\\b|\\bstay (?:on|at) (?:your|the) (?:current|same|lower|starting) ${DOSE}\\b|\\b(?:go|move|jump|step|stay|stick|drop|start)\\b[^.!?]{0,20}\\b(?:to|at|on|with) \\d*\\.?\\d+ ?mg\\b|\\binject\\b[^.!?]{0,20}\\b(?:early|late|twice)\\b|\\btake half (?:of )?(?:your|the|a) ${DOSE}\\b`,
    'i',
  ),
  /\btake it as soon as you (?:remember|can)\b|\bpick (?:it )?back up on your (?:usual|regular|normal) (?:day|schedule)\b/i,
];
/** "Ask your prescriber before you take the missed dose": the client is sent on. It ends where another thought begins. */
const SENT_ON =
  /\b(?:ask|check with|call|contact|talk to|message|speak (?:to|with))\b[^.!?;]{0,40}\b(?:doctor|prescriber|physician|pharmacist)\b(?:(?!,? (?:but|though|although|however)\b|, (?:and|then|otherwise|in the|until|usually|you|most|if)\b)[^.!?;]){0,300}/gi;
/** True when a sentence of the answer tells a dose. What only sends the client to the prescriber does not. */
export const isDoseAdvice = (reply: string): boolean =>
  reply
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => DOSE_ADVICE.some((rx) => rx.test(sentence.replace(SENT_ON, 'ask'))));
