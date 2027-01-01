/**
 * ROMAN-EMERGENCY-WORDS-BE: a question about a missed, moved, doubled or
 * stepped-up dose of a medicine. Roman never answers it in its own words: the
 * client gets romanDoseReply (roman-post-check.ts) before any model is asked,
 * and `isDoseAdvice` holds back a model answer that tells a dose all the same.
 * `withoutTheDose` reads once more what it lets out.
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

/** "Do i just take it now" asks what "do i take it now" asks. Read once more only where `asksAboutDose` says no. */
export const asksAboutDoseInMoreWords = (text: string, taken: boolean): boolean =>
  asksAboutDose(
    text.replace(/\b((?:should|can|could|may|do) i) (?:(?:still|just|also|even|now) )+/gi, '$1 '),
    taken,
  );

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
/** The owner's own words, or nearly: no dose stands beside them, however it is told. */
const OWN_WORDS =
  /\b(?:cannot|can['\u2019]t) advise on doses,? and I (?:will not|won['\u2019]t) guess\b/i;

/** True when an answer tells a dose, or holds the owner's sentence, which stands alone. */
export function isDoseAdvice(reply: string, clientWords = ''): boolean {
  if (OWN_WORDS.test(reply)) return true;
  const named = IS_NAMED.test(reply) || IS_NAMED.test(clientWords);
  const tells = named ? [...TELLS_A_DOSE, ...TELLS_A_DOSE_OF_THE_NAMED] : TELLS_A_DOSE;
  return reply
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => tells.some((rx) => rx.test(sentence.replace(SENT_ON, 'ask'))));
}

// ─── the answer once more, sentence by sentence ──────────────────────────────

/** Where a clause ends and a step may begin: "ask your doctor, but take the late one within 4 days". */
const SO_FAR =
  '(?:(?!,? (?:but|though|although|however)\\b|(?<!\\b(?:before|whether|if|until)\\b[^.!?;]{0,80}), or\\b|, (?:and|then|otherwise|in the|until|usually|you|most|many|some|if|the|it|people)\\b)[^.!?;]){0,300}';
/** A decline reaches to the next clause that begins with a step: "I cannot say for sure, so take two". */
const UP_TO_A_STEP = SO_FAR.replace(
  '(?:(?!',
  '(?:(?!(?<!\\b(?:whether|if|how|when)\\b[^.!?;]{0,80})(?:[,:]| -| so| and| then| because| just)(?: \\w+){0,2} (?:tak(?:e|ing)|doubl(?:e|ing)|inject|skip|move|use|go up|stay|stick|(?:re)?start)\\b|',
);
/** Nothing is told by "ask your prescriber before you take it", "never skip one", "I cannot say whether to double it". */
const TELLS_NOTHING = new RegExp(
  [
    `\\b(?:ask|check with|call|contact|talk to|message|speak (?:to|with))\\b[^.!?;]{0,40}\\b(?:doctor|prescriber|physician|pharmacist)\\b${SO_FAR}`,
    "\\b(?:never|do not|don'?t|avoid)\\b[^.!?;]{0,60}\\b(?:without (?:asking|talking|checking)|(?:before|until|unless) you)\\b[^.!?;]{0,80}",
    "\\b(?:never|do not|don'?t|avoid) (?:take|taking|skip\\w*|doubl\\w*|mov\\w*|inject\\w*|chang\\w*|stop\\w*|use)(?:(?:, (?:tak\\w+|skip\\w*|doubl\\w*|mov\\w*|inject\\w*|chang\\w*|stop\\w*))*,? (?:or|and) (?:take|taking|skip\\w*|doubl\\w*|mov\\w*|inject\\w*|chang\\w*|stop\\w*))?(?: (?:another|any more|a second|an extra) (?:dose|shot|jab|injection|pen))?",
    `\\b(?:cannot|can'?t|won'?t|not able to|not) (?:\\w+ ){0,2}(?:advise|tell|say|give|recommend|guess|speak)\\b${UP_TO_A_STEP}`,
  ].join('|'),
  'gi',
);
const told = (sentence: string) => sentence.replace(TELLS_NOTHING, 'ask');
const OWN_ADVICE = /\bbefore you skip, move, double or change one\b/i;
/** Roman declines, in the owner's words or in others: the answer is about a dose, so a step needs no name of a medicine. */
const DECLINES =
  /\b(?:cannot|can'?t|won'?t|not able to) (?:\w+ ){0,2}(?:advise|tell|say|give|recommend|guess|speak)\b[^.!?,]{0,30}\b(?:dos(?:e|es|ing|age)|medic\w+|shots?|injections?)\b/i;
/** A follow-up of small words only: "so what now?", "can i do it today then". Anything else ends an earlier question about a dose. */
const BARE_FOLLOW_UP =
  /^(?:\W*\b(?:what|now|so|and|but|ok|okay|then|next|do|should|can|could|would|i|you|it|that|this|is|be|about|how|when|why|long|please|help|hey|roman|well|um|just|tell|me|yes|no|yeah|think|suggest|recommend|advice|any|ideas?|the|to|or|not|if|fine|bad|good|right|safe|still|today|tonight|tomorrow|wait)\b)*\W*$/i;
const OF_A_MEDICINE = new RegExp(
  `\\b(?:${NAMED_MEDICINE}|dos(?:e|es|age|ing)|shots?|jabs?|injections?|inject\\w*|pens?|pills?|tablets?|meds?|medic\\w+|prescri\\w+)\\b`,
  'i',
);
/** Training told or asked about since. */
const TRAINS =
  /\b(?:work ?outs?|working out|train(?:ing)?|gym|class|sessions?|leg day|legs|arms|abs|cardio|squats?|deadlifts?|bench|lift(?:ing)?|stretch(?:es|ing)?|plan)\b/i;
/** Food, sleep and the like end it only when they are asked about: "can i have a coffee before the gym". */
const ASKS_OF_ELSE =
  /^(?=.*\?|\W*(?:can|could|should|do|does|is|are|am|will|would|what|which|when|how)\b).*\b(?:coffee|creatine|eat|food|snack|sleep|rest)\b/i;
/**
 * The client told of a missed or changed dose, now or as the last matter of the earlier
 * messages. They come in one line, oldest first, joined by ". " (`clientWordsInOrder`). A
 * question about training in between ends the one about the dose. Each is read by itself.
 */
const askedOfADose = (clientWords: string, now: string): boolean => {
  const asks = (said: string) => CHANGE_OF_IT.test(said) && !NO_MEDICINE.test(said);
  if (asks(now)) return true;
  if (!BARE_FOLLOW_UP.test(now) && !OF_A_MEDICINE.test(now)) return false;
  const earlier = clientWords.endsWith(now) ? clientWords.slice(0, -now.length) : clientWords;
  const last = earlier
    .split(/\n|(?<=[.!?])\s/)
    .reverse()
    .find((said) => asks(said) || TRAINS.test(said) || ASKS_OF_ELSE.test(said));
  return last !== undefined && asks(last);
};
/** A step told in such an answer: an amount, "half", "double", "take it", "the late one". */
const STEP_TOLD = new RegExp(
  `\\b(?:${[
    PEN_STEP,
    'half\\b(?! an? (?!dose|pen|shot|jab|injection|tablet|pill)\\w+)',
    'doubl(?:e|ing)(?![- ]check)',
    'inject',
    // What is done with it.
    '(?:split(?:ting)?|take|taking|use|skip|skipping|repeat|leave out) (?:it|them|(?:this|that) (?:one|week)|one|two|both|another|(?:the|your|a) (?:\\w+ )?(?:one|tablet)s?)',
    '(?:have|do) (?:both|(?:this|that) (?:one|week))|then have (?:it|one)|(?:not|not to) step up|go ahead with (?:it|that)|leave (?:it|(?:this|that) one) out|(?:push|move|shift) (?:it|that|them) (?:to|back|up|forward)',
    'hold(?:ing)? off|paus(?:e|ing)(?: it)? for|(?:stop|quit)\\w* it for|start low|(?:restart|resume)s? (?:it|you|at|on|with)|(?:go|step|move|drop) (?:back )?(?:to|up|down) (?:a|one|the|your) (?:\\w+ )?(?:step|level)',
    // When.
    '(?:late|missed) one can|for the (?:late|missed) one|(?:go|space (?:it|them)(?: out)?|stretch (?:it|them)(?: out)?)(?: to)? every (?:\\w+ ){0,2}(?:days|weeks)(?! (?:to|with|on)\\b)|wait for that one|wait(?:ing)? (?:until|till|for) (?:the|your) (?:\\w+ ){0,2}(?:day|one|week|\\w+day)|(?:one|an) extra|(?:hours?|days?|weeks?) (?:late|early)|(?:two|2|both|twice) (?:in|within) (?:one|a|the same) (?:week|day)',
    '(?<!\\b(?:seen|see|checked|call|care|help)\\b[^.!?]{0,30})within \\w+ (?:hours|days)(?![^.!?]{0,20}\\b(?:call|see|get|go to|doctor)\\b)',
    '(?:one|two|both|half) (?:is|are|would be) (?:fine|ok|okay|safe)',
  ].join('|')})\\b`,
  'i',
);
/** The medicine itself in such an answer, asked for by nobody: "two pens back to back is something people do". */
const DOSE_TOLD =
  /(?<!\b(?:after|since|not take|not use) (?:your |the |a |another |any )?(?:\w+ )?)\b(?:dos(?:e|es|ing)|shots?|jabs?|injections?|(?:two|second|next|mg|another|extra) pens?|this week's out)\b(?! (?:of|day)\b)/i;
/** What is said about food or training is no step, except "with food". */
const FOOD_OR_TRAINING =
  /(?<!\bwith (?:a |some )?)\b(?:foods?|meals?|snacks?|desserts?|hungry|eat\w*|plates?|protein|vegetables|water|lit(?:er|re)s?|carbs|calories|walk\w*|sessions?|work ?outs?|train\w*|sets?|reps|leg day|class|gym|run(?:ning)?|movement|deadlifts?|squats?|lift\w*|your weight|pounds|breakfast|lunch|dinner|dumbbells?|effort|easy|slow|rest day|bed|sleep|at a time)\b/i;
/**
 * Beside a step every sentence with one of these goes too, unless it sends to help.
 * Beside the owner's sentence only help and what is said about a sign stay at all.
 */
const MAY_BE_A_STEP =
  /\d\.\d|\b\d+ ?(?:mg|ml|units?|clicks?)\b|\b(?:half|twice|two|both|one|dos(?:e|es|ing|age)|shots?|jabs?|injections?|pens?|pills?|tablets?|tak(?:e|ing)|skip\w*|inject\w*|restart\w*|resum\w*|wait(?:ing)?|catch up|make up|leav(?:e|ing)|stay (?:at|on)|go back|back to|up to|hours?|days?|weeks?|(?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|schedule|usual\w*|normal\w*|common|typical\w*|most|many|others|label|leaflet|late|later|early|earlier|sooner|as soon as|fine|safe|okay|ok|allowed|enough|no (?:harm|risk|problem)|not an emergency)\b/i;
/** A sign, or what to do about one: "do not stay alone with that pain", "small sips of water". */
export const FEELS_ILL =
  /\b(?:pains?|hurt\w*|ach(?:es?|ing)|sick|ill|unwell|nause\w*|vomit\w*|(?:throw|threw|throwing) up|puk\w*|faint\w*|dizz\w*|light-?headed|pass(?:ed|ing)? out|weak|rash|hives|itch\w*|swell\w*|swollen|bleed\w*|blood|fever\w*|chest|breath\w*|heart|cramp\w*|numb|blurr\w*|awful|terrible|scared|serious|alone|sips?|water)\b/i;
/** Who or what helps: beside a dose such a sentence stays unless it tells one itself. */
const NAMES_HELP =
  /\b(?:doctor|prescriber|physician|pharmacist|nurses?|clinics?|walk-in|medical|(?:get|be|been|yourself|someone) (?:\w+ )?(?:seen|checked|looked at|care|help)|(?:needs?|ask for|find|seek|call for) (?:\w+ )?(?:help|care)|fluids)\b/i;

const THE_ONE_MISSED =
  /\b(?:take|inject|use|have) (?:the|that) \w+ you (?:missed|skipped|forgot)\b/i;
const RESTART_AT = new RegExp(`\\brestart\\b(?: \\w+){0,2} (?:at|on|with) ${PEN_STEP}`, 'i');
/** What is said about food or training stays, unless it could be about the dose as well. */
const NOT_ONLY_FOOD =
  /\b(?:(?:hav|tak|us|mov|leav|do|skip|push|hold|spac)\w* (?:it|one|them|that|this|another|both|two)|wait\w*|late|missed|schedule|usual\w*|dos\w+|shots?|jabs?|injections?|inject\w*|pens?|pills?|tablets?|twice|doubl\w+|\d+ ?(?:mg|ml|units?|clicks?))\b/i;

/**
 * An answer that tells a dose or holds the owner's sentence, with that sentence
 * in the place of every other one about the dose. Null when neither is in it, an
 * empty text when nothing else is. A sentence that tells a dose goes, whatever else
 * it names. Every other one that sends to a doctor, names the coach or is about food stays.
 */
export function withoutTheDose(
  reply: string,
  clientWords: string,
  now: string,
  sentence: string,
  sendsToHelp: (sentence: string) => boolean,
): { text: string; namesHelp: boolean } | null {
  const own = OWN_WORDS.test(reply);
  const steps = [...TELLS_A_DOSE, THE_ONE_MISSED];
  if (IS_NAMED.test(reply) || IS_NAMED.test(clientWords)) {
    steps.push(...TELLS_A_DOSE_OF_THE_NAMED, RESTART_AT);
  }
  const declines = own || DECLINES.test(reply) || askedOfADose(clientWords, now);
  const all = reply.split(/(?<=[.!?])\s+/);
  const helps = (s: string) => sendsToHelp(s) || NAMES_HELP.test(s);
  const isStep = (s: string) =>
    steps.some((rx) => rx.test(told(s))) ||
    (declines &&
      (own || !(FOOD_OR_TRAINING.test(s) || NO_MEDICINE.test(s))) &&
      (STEP_TOLD.test(told(s)) || (DOSE_TOLD.test(told(s)) && !/\?/.test(s) && !helps(s))));
  if (!own && !all.some(isStep)) return null;
  const goes = (s: string) =>
    isStep(s) ||
    (!helps(s) &&
      !/\bcoach\b/i.test(s) &&
      !(FOOD_OR_TRAINING.test(s) && !NOT_ONLY_FOOD.test(s)) &&
      (MAY_BE_A_STEP.test(told(s)) || (own && !FEELS_ILL.test(s))));
  const kept = all.filter((s) => OWN_WORDS.test(s) || !goes(s));
  const rest = kept.filter((s) => !OWN_WORDS.test(s) && !OWN_ADVICE.test(s));
  if (!rest.length) return { text: '', namesHelp: false };
  if (!own) kept.splice(all.findIndex(goes), 0, sentence);
  return {
    text: kept.length === all.length && own ? reply : kept.join(' '),
    namesHelp: rest.some(helps),
  };
}
