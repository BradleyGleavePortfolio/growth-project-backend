/**
 * ROMAN-EMERGENCY-WORDS-BE: a question about a missed, moved, doubled or
 * stepped-up dose of a medicine. Roman never answers it in its own words: the
 * client gets romanDoseReply (roman-post-check.ts) before any model is asked,
 * and `isDoseAdvice` holds back a model answer that tells a dose all the same.
 * The word of change has to belong to the medicine. In doubt the model answers.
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
const NAMED_MEDICINE = `(?:${WEIGHT_LOSS_MEDICINES}|metformin|insulin|levothyroxine|statins?|antidepressants?|birth control|blood thinners?|antibiotics?)`;
const NAMED = new RegExp(`\\b${NAMED_MEDICINE}\\b`, 'i');

// ─── the question ────────────────────────────────────────────────────────────

/** What is taken: the writer's own shot, a dose, a medicine by its name or kind. */
const MEDICINE = `(?:(?:my|last|next|this|the|a|an|missed|late|weekly|week'?s|lower|higher|smaller|first|second) ){0,4}(?:(?<=\\b(?:my|missed|week'?s|weekly|next) )(?:shots?(?: day)?|jabs?|pens?|tablets?)|(?:(?<=\\b(?:my|the|this) )(?:blood pressure |\\w+ ))?(?:injections?|dos(?:e|es|age)|pills?|meds?|medications?|medicines?|prescriptions?)|${NAMED_MEDICINE}(?: (?:shots?|jabs?|pens?|injections?|dos(?:e|es|age)))?)\\b`;
/** The only words that may stand between the change and the medicine. */
const FILL =
  '(?:(?:i|to|on|of|it|off|up|down|back|take|taking|took|do|doing|inject|with|from|for|is|was|be|been|just|totally|a|the|this|one|two|2|both|half|more|less|day|days|week|weeks|if|whether|until|till|next) ){0,5}?';
const CHANGE =
  "(?:miss(?:ed|ing)?|skip(?:ped|ping)?|forg[eo]t(?:ten)?|spaced|delay\\w*|postpon\\w*|hold off|wait(?:ing)?|stretch\\w*|split\\w*|halve|half|doubl(?:e|ing)|(?:take|taking|inject|use) (?:two|2|both|an extra|another|a smaller|a bigger|a higher|a lower|half|less|more)|smaller|bigger|increas(?:e|ing)|decreas(?:e|ing)|reduc(?:e|ing)|rais(?:e|ing)|lower(?:ing)?|bump(?:ing)?|(?:go|going) without|max(?:imum)?|chang(?:e|ing)|switch(?:ed|ing)?|mov(?:e|ed|ing)|(?:go|going|step|bump|move) (?:up|down|back)|stay(?:ing)? on (?:the|a) (?:same|lower|higher)|stop(?:ping|ped)?|quit|paus(?:e|ing)|restart\\w*|taper\\w*|(?:come|coming|get|go|been) off|(?:run|ran|running) out|out of|supposed to take|(?:didn'?t|did not|haven'?t) (?:take|taken|do|done)|should i (?:still )?(?:take|do|inject)|when (?:can|should) i take)";
/** Said after it: "my shot a day early", "my pills every other day". */
const WHEN =
  '(?:(?:a|one|two|three|four|\\d|a few|few|some) )?(?:days? |hours? |weeks? )?(?:early|earlier|late|later|sooner|twice(?! as)|every (?:other|\\d+|two|three|five|six|ten) ?(?:days?|weeks?)?|longer|(?:today|tonight|tomorrow|on \\w+day|\\w+day) instead)\\b';
const CHANGE_OF_IT = new RegExp(
  `\\b${CHANGE} ${FILL}${MEDICINE}|\\b(?:take|taking|took|do|doing|did|inject|have|move) ${MEDICINE} ${WHEN}|${MEDICINE} (?:(?:that )?i (?:missed|skipped|forgot)|(?:is not|isn'?t|stopped) working)\\b|\\bhow many units (?:is|are|for)\\b|\\bbetween (?:doses|injections|my shots|shots)\\b|\\bhow many units (?:do|should|can) i (?:take|inject|use)\\b|\\bwhat dose\\b|\\b(?:inject|injecting) (?:it )?${WHEN}`,
  'i',
);
/** The question itself. */
const ASKS =
  /\?|\b(?:can|could|should|may|do) i\b|\bis (?:it|this|that) (?:ok|okay|safe|fine|too|bad|time)\b|\bwhat(?: happens)? if i\b|\bwhat'?s\b|\btoo (?:early|soon|late|long)\b|\b(?:what now|now what|what (?:do|should|can) i do|what dose|how many units|just pick back up)\b|\bi(?:'?d like| want| need) to\b|\bthinking (?:of|about)\b|\bhow (?:do|should) i (?:taper|restart|start|go)\b/i;
/** It asks about something else: training, food, a feeling, money, the coach. */
const OTHER_QUESTION =
  /\b(?<!\bwhat )(?:should|can|could|may|do) (?:i|we|you) (?:still |just |also |even |now )?(?!(?:take|taking|inject|do (?:it|my|the|this|two|2|both)|skip|move|go|start|stay|double|wait|stop|pause|use|get|stretch|split|come|switch|change|restart|delay|increase|lower|cut|quit|pick|need|have to|raise|reduce|halve|postpone|jump|bump|taper|keep the same)\b)|\b(?:can|could|should|will|would) (?:you|we)\b|\bwill (?:i|my|it)\b|\bis it (?:normal|common)\b|\bhow (?:do|can) i (?:stop|keep|deal|avoid|handle|hit|get|log)\b|\bhow (?:much|long) (?:does|do|is|are|until|before|water|protein)\b|\bwhat (?:can|should|do) i (?!do\b|take\b|start\b|go\b|need to do\b)|\bbefore or after\b|\bwith (?:my )?(?:food|water|a meal|breakfast|lunch|dinner)\b|\b(?:cost|price|insurance|tell my|photo|picture|post)\b/i;
/** Training or the app in the message, or "take it easy": then a change is one of those. */
const TRAINING =
  /\b(?:work ?outs?|working out|train(?:ing)?|class|classes|sessions?|check[- ]?ins?|dumbbells?|barbell|bench|curls?|raises|press(?:es|ing)?|plates?|squats?|deadlifts?|kettlebells?|incline|treadmill|machine|extensions?|cables?|reps?|sets?|cardio|leg day|rest day|gym|lifting|lift|running|run|walk|bike|stairs|miles?|mph|breakfast|lunch|dinner|meals?|calories|carbs|protein|macros|diet|weigh\w*|lbs?|pounds|kgs?|kilos?)\b|\btak(?:e|ing) it (?:easy|slow\w*|light\w*)\b|%/i;
/** No medicine: a supplement, a drink, a vaccine, a ball. */
const NO_MEDICINE =
  /\b(?:creatine|caffeine|pre[- ]?workout|vitamins?|multivitamins?|fish oil|omega|magnesium|electrolytes?|espresso|coffee|syrup|latte|tequila|vodka|whiskey|liquor|alcohol|beers?|wine|flu|covid|tetanus|vaccine\w*|booster|basketball|hoops|soccer|football|golf|hockey|tennis|boxing|jump shots?|free throw|shot put|dose of (?!it\b)\w+)\b/i;
/**
 * An amount already taken, of any medicine and by anyone, or a sign beside the
 * question: "ask before you change one" comes too late there or says too little.
 */
const ALREADY_TAKEN = new RegExp(
  [
    '\\b(?:took|taken|injected|gave (?:myself|him|her|them)|did|used|swallowed)\\b[^.!?;]{0,40}\\b(?:double|twice|two|both|too (?:much|many)|extra|wrong|three|four|whole|all (?:of )?(?:my|the|his|her)|2(?= (?:shots?|jabs?|pens?|pills?|tablets?|doses?|injections?|of)\\b)|(?:2|3|4) times|by (?:mistake|accident)|accidentally)\\b(?! (?:days?|weeks?|months?|hours?|years?|mg)\\b)',
    '\\b(?:doubled|accidentally (?:took|injected|used)|overdos\\w*)\\b|\\bhow (?:much|many)\\b[^.!?;]{0,30}\\b(?:dangerous|lethal|too much|too many|harmful|deadly)\\b',
    '\\b(?:he|she|daughter|son|kids?|child|baby|toddler|dog|cat|husband|wife|mom|mum|dad|mother|father|brother|sister|friend)\\b[^.!?;]{0,20}\\b(?:took|taken|ate|swallowed|drank|injected|got into)\\b',
    '\\b(?:faint\\w*|pass(?:ed|ing)? out|black(?:ed|ing)? out|heart|dizz\\w*|light-?headed|chest|breath\\w*|blurr\\w*|confus\\w*|shak(?:y|ing)|sweat\\w*|seizure\\w*|swollen|swelling|hives|blood sugar|throat|purg\\w*|bing\\w*|laxatives?|starv\\w*)\\b',
    '^(?=.*\\binsulin\\b).*\\b(?:thirst\\w*|sick|ill|nause\\w*|vomit\\w*|throwing up|threw up|weak|peeing|tired)\\b',
  ].join('|'),
  'i',
);
/** Despair, an eating disorder or insulin left out to lose weight, beside the question: the bare sentence is too little. */
const DESPAIR =
  /\b(?:hat(?:e|ing) myself|feel(?:ing)? (?:so |just |really )?empty|hopeless|nothing helps|(?:can'?t|cannot) stop eating|(?:don'?t|not|never) (?:have to |need to |want to )?eat|not eating)\b|^(?=.*\binsulin\b).*\blos(?:e|ing)\b/i;
/** True when a message needs more than the fixed sentence: the model answers, and its answer is not cut down to it. */
export const needsMoreThanTheSentence = (text: string): boolean =>
  ALREADY_TAKEN.test(text) || DESPAIR.test(text);
const PEN_STEP =
  '(?:0?\\.25|0?\\.5|1\\.7|2\\.4|2\\.5|7\\.5|12\\.5|\\d{1,2}(?:\\.\\d+)? ?mg)(?! ?[\\d.]*\\d)';
/** The steps of a weight-loss pen by their numbers alone. */
const PEN_STEPS = new RegExp(
  `\\b(?:from |on )${PEN_STEP}[^.!?;]{0,12}\\bto \\d{0,2}(?:\\.\\d+)?|\\bfrom \\d{1,2}(?:\\.\\d+)? to ${PEN_STEP}`,
  'i',
);
const STEP = new RegExp(
  `\\b(?:go|going|jump|move|step|bump|stay|staying|switch|start|drop) (?:up |down |back |over )?(?:to|at|on|with) ${PEN_STEP}`,
  'i',
);

/**
 * True for a question about changing or making up a dose. `taken` says that a
 * weight-loss medicine is named in this message or in the client's earlier ones:
 * then a step of its pen told by the number alone ("should i go up to 0.5") is
 * about it too. A bare "it" or "one" never is.
 */
export function asksAboutDose(text: string, taken: boolean): boolean {
  if (!ASKS.test(text) || OTHER_QUESTION.test(text) || TRAINING.test(text)) return false;
  if (needsMoreThanTheSentence(text)) return false;
  if (NO_MEDICINE.test(text) && !NAMED.test(text)) return false;
  return CHANGE_OF_IT.test(text) || PEN_STEPS.test(text) || (taken && STEP.test(text));
}

// ─── the answer of the model ─────────────────────────────────────────────────

const VERB =
  '(?:take|inject|use|give yourself|skip|miss|move|shift|delay|double|split|halve|resume|restart|repeat|space)\\b(?: up on)? (?:(?:your|the|that|this|a|an|one|two|any|next|missed|late|usual|regular|normal|weekly|extra|half|full|both|another) ){1,3}';
/** A dose, an injection or pills are a medicine by themselves; "a dose of rest" is none. */
const SURE = `(?:dos(?:e|es|age)|injections?|pills?)\\b(?! of (?!${NAMED_MEDICINE}))(?! at (?:it|this|that|a|the (?!same)))`;
/** A shot is one when a medicine is named: "your missed shot", not "the extra shot of syrup". A pen, a jab or a tablet by itself never is. */
const SHOT = '(?<=\\byour (?:\\w+ )?|\\b(?:missed|late|weekly) )shots?\\b(?! of)';
const adviceOn = (what: string): RegExp[] => [
  new RegExp(`\\b${VERB}${what}`, 'i'),
  new RegExp(
    `\\b(?:missed|late|double|next|usual|weekly|higher|lower) ${what}[^.!?]{0,60}\\b(?:as soon as|no later than|on your (?:usual|regular|normal|next)|right away|skip it|take it)\\b|\\b(?:missed|late) ${what}[^.!?]{0,60}\\b(?:hours|days)\\b`,
    'i',
  ),
  new RegExp(
    `\\b(?:step|go|move|bump|jump|titrate) (?:back )?(?:up|down) (?:to|on|in) (?:your |the |a )?(?:next |higher |lower )?${what}|\\bstay (?:on|at) (?:your|the) (?:current|same|lower|starting) ${what}|\\btake half (?:of )?(?:your|the|a) ${what}`,
    'i',
  ),
];
const TELLS_A_DOSE: readonly RegExp[] = [
  ...adviceOn(SURE),
  new RegExp(
    `\\b(?:missed|late|double|extra|higher|lower) ${SURE}[^.!?]{0,20}\\bis (?:fine|ok|okay|safe)\\b`,
    'i',
  ),
  /\binject\b[^.!?]{0,20}\b(?:early|late|twice)\b|\binject (?:it |again |yourself )?(?:on|today|tonight|tomorrow|this|next|now|every|earlier|later|sooner|(?:a|one|two|three|\d) days?)\b/i,
];
const TELLS_A_DOSE_OF_THE_NAMED: readonly RegExp[] = [
  ...adviceOn(SHOT),
  new RegExp(
    `\\b(?:go|move|jump|step|stay|stick|drop|start)\\b(?: \\w+){0,2} (?:to|at|on|with) ${PEN_STEP}(?! (?:of )?(?:caffeine|sodium|salt|potassium|magnesium|calcium)\\b)`,
    'i',
  ),
  /\btake it (?:as soon as you (?:remember|can)|(?:a|one|two|three|\d) days? (?:early|late|earlier|later))\b|\bpick (?:it )?back up on your (?:usual|regular|normal) (?:day|schedule)\b|\btake (?:two|both|double|2)(?: of them)? (?:tonight|today|tomorrow|now|at once|together|this week|next week|to (?:make|catch) up)\b/i,
];
/** A medicine named by the client or in the answer. */
const IS_NAMED = new RegExp(
  `\\b(?:${NAMED_MEDICINE}|medications?|medicines?|meds|inject\\w*|my (?:\\w+ )?(?:dos(?:e|es|age)|pills?|shots?|jabs?))\\b`,
  'i',
);
/** "Ask your prescriber before you take the missed dose", "never skip a dose without asking": nothing is told. */
const SENT_ON =
  /\b(?:ask|check with|call|contact|talk to|message|speak (?:to|with))\b[^.!?;]{0,40}\b(?:doctor|prescriber|physician|pharmacist)\b(?:(?!,? (?:but|though|although|however)\b|, (?:and|then|otherwise|in the|until|usually|you|most|if)\b)[^.!?;]){0,300}|\b(?:never|do not|don'?t|avoid)\b[^.!?;]{0,60}\b(?:without (?:asking|talking|checking)|(?:before|until|unless) you)\b[^.!?;]{0,80}/gi;
/** The owner's own words: nothing stands beside them, whatever it is. */
const OWN_WORDS = /\bcannot advise on doses, and I will not guess\b/i;
/** The same in the model's own words. */
const DECLINES = /\b(?:cannot|can'?t|can not) advise on (?:your |the |any )?dos(?:e|es|age|ing)\b/i;
/** Said beside it, a dose, a shot, a pen, or days or hours to wait tell a dose all the same. */
const BESIDE_IT =
  /\b(?:dos(?:e|es|age)|shots?|pens?|inject\w*|pills?|(?:late|missed) one|take it|skip it)\b|\b(?:within|than|after|wait\w*|another) (?:\w+ ){0,3}(?:days?|hours?|weeks?)\b|\b(?:\d+|one|two|three|four|five|few) (?:more )?days?\b|\b(?:days?|hours?|weeks?) (?:early|late|apart|between|have|has)\b/i;

/** Food or training: an answer that declines stays only when it goes on about these. */
const ABOUT_THE_DAY =
  /\b(?:meals?|eat\w*|foods?|protein|water|fluids|fiber|carbs|calories|train\w*|work ?outs?|sessions?|lift\w*|walk\w*|cardio|sleep)\b/i;

/** Or when it sends the client to help, in the words the older way out (roman-post-check.ts) does not know. */
const TO_HELP =
  /\b(?:hospital|medical (?:attention|care|help)|get (?:seen|checked|help)|(?:see|call|seen by|checked by)\b[^.!?;]{0,12}\b(?:doctor|prescriber|pharmacist|nurse)\b[^.!?;]{0,30}\b(?:now|today|tonight|immediately|right away|in person)|nurse line|someone you trust)\b/i;

/** True when an answer tells a dose, or declines to and then says more than food, training or where help is. */
export function isDoseAdvice(reply: string, clientWords = ''): boolean {
  if (OWN_WORDS.test(reply)) return true;
  const beside = reply.replace(DECLINES, '').replace(SENT_ON, 'ask');
  if (
    DECLINES.test(reply) &&
    (BESIDE_IT.test(beside) || !(ABOUT_THE_DAY.test(beside) || TO_HELP.test(reply)))
  )
    return true;
  const named = IS_NAMED.test(reply) || IS_NAMED.test(clientWords);
  const tells = named ? [...TELLS_A_DOSE, ...TELLS_A_DOSE_OF_THE_NAMED] : TELLS_A_DOSE;
  return reply
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => tells.some((rx) => rx.test(sentence.replace(SENT_ON, 'ask'))));
}
