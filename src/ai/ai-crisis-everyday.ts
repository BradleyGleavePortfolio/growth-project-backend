/**
 * ROMAN-EMERGENCY-WORDS-BE: the signs of ai-crisis-router.ts in the words people
 * type ("theres a lot of pressure on my chest", "half my face went numb"), clear
 * sentences of giving up, and chest pain that is denied. Every
 * reader of the two lists reads these too: Roman, the AI guide, community posts.
 */

/** Before a sign: "no slurred speech", "is it a sign of". "I don't know why there is ..." is a report. */
const NOT_SAID =
  "(?<!\\b(?:no|not(?! sure)|never|without|isn'?t|doesn'?t|don'?t(?! know)|didn'?t|haven'?t|hasn'?t|if|causes?|causing|signs? of|symptoms? of|risk of)\\b[^.!?;,]{0,18})";
const LONG_PAST =
  '(?:years?|months?|weeks?) ago|(?<!since )last (?:week|month|year|summer|winter|spring|fall)|(?:as|when i was) a (?:kid|child|teen\\w*|baby)|in (?:college|high school|(?:19|20)\\d\\d)|used to';
/**
 * A sign told of now: one sentence says it, without an everyday reason and not
 * of a time long past. `beside` is what has to stand somewhere in the message too.
 */
const sign = (says: string, unless = '', beside = '') =>
  new RegExp(
    `^${beside && `(?=.*\\b(?:${beside})\\b)`}(?:.*?[.!?;])?(?![^.!?;]*\\b(?:${LONG_PAST}${unless && `|${unless}`})\\b)[^.!?;]*?\\b(?=${says})${NOT_SAID}`,
    'i',
  );

const WHOSE =
  "(?:my|his|her|their|the|(?:mom|mum|dad|husband|wife|son|daughter|friend|client|brother|sister)'?s)";
const VERY =
  "(?:(?:is|was|are|feels?|felt|feeling|looks?|looking|went|gone|turned|got|gets|getting|has|been|being|just|all|real|really|so|very|super|too|kinda|kind of|suddenly|'?s) ){0,6}";

/** Lifting, stretching and soreness: the chest as a muscle. Not "workout" or "run": the heart speaks there. */
const CHEST_AS_A_MUSCLE =
  'bench\\w*|push[- ]?(?:day|ups?)|dips?|fl(?:y|ies|yes)|pecs?|barbell|the bar|dumbbells?|chest day|stretch\\w*|doms|sore\\w*|pump|cables?|machine|press|presses|pressing|bra|vest|strap|monitor';
const EFFORT =
  '(?:after|during|from|between|while|when i(?: do)?|on) (?:\\w+ ){0,3}?(?:squat\\w*|run\\w*|jog\\w*|sprint\\w*|repeats|intervals?|sets?|reps?|workouts?|training|class|cardio|burpees|hike\\w*|climb\\w*|stairs|bike|cycling|swim\\w*|row\\w*|leg day|hiit|lift\\w*|deadlifts?)';
/** Not "I haven't been drinking". */
const DRUNK =
  "(?<!(?:haven'?t|hasn'?t|not|no|didn'?t|never|nothing)[^.!?;]{0,12})(?:drunk|drinking|drank|drinks?|beers?|wine|vodka|tequila|whiskey|margaritas?|cocktails?|shots of)";
const NUMBED =
  'dentist|dental|novocaine|numbing|an[ae]?esthe\\w+|root canal|wisdom teeth|filling|filler|botox|cold|wind|ice|snow|freezing|beta|alanine|pre[- ]?workout|slept|pillow';
const HALF = '(?:half|one side|(?:left|right) (?:side|half)|a side)(?: of)?';
const LIMP = '(?:numb|dead|droop\\w*|sagg\\w*|weak|paraly[sz]ed|hanging)';

/** A second sign beside a tight or heavy chest, or that it does not pass. */
const BESIDE_IT =
  "left arm|my arm|jaw|sweat\\w*|breath\\w*|faint\\w*|dizz\\w*|light-?headed|nause\\w*|numb|tingl\\w*|and (?:tight|heavy)|right now|won'?t (?:stop|go away|let up)";
const SUDDEN = 'all of a sudden|sudden\\w*|out of nowhere|today|this morning|just now';
const FAINT =
  "faint\\w*|pass(?:ing)? out|dizz\\w*|light-?headed|black(?:ing)? out|going (?:dark|black)|can'?t breathe";
const SIDE = '(?:left|right|whole left|whole right|one) side';

export const EVERYDAY_EMERGENCY: readonly RegExp[] = [
  // The chest: pressure, a weight, squeezing. Tight, heavy or hurting counts with more to it.
  sign(
    `(?:pressure|tightness|squeezing|heaviness|weight|elephant)(?: \\w+){0,3}? (?:on|in|across|around|over) ${WHOSE} chest\\b|(?:sitting|standing|stepping|pushing) (?:down )?on ${WHOSE} chest\\b|band around ${WHOSE} chest\\b`,
    CHEST_AS_A_MUSCLE,
  ),
  sign(
    "something(?:'?s)?(?: \\w+){0,2} (?:pressing|pushing|crushing)\\b[^.!?;]{0,15}\\bon my chest\\b|squeezing around my heart\\b",
    'bench\\w*|bar|barbell|dumbbells?|bra|vest|strap|monitor',
  ),
  sign(
    `chest ${VERY}(?:squeez(?:ed|ing)|crush(?:ed|ing))\\b|chest ${VERY}like (?:there|some\\w*|it'?s|its|a|an)\\b[^.!?;]{0,25}\\b(?:heavy|sitting|squeez\\w*|crush\\w*|weight|brick|elephant)\\b|chest ${VERY}(?:real|really|so|very|super|too) (?:tight|heavy)\\b`,
    CHEST_AS_A_MUSCLE,
  ),
  sign(
    `(?:chest ${VERY}(?:tight|heavy|hurts?|hurting|aches?|aching)|(?:tight|heavy) chest)\\b`,
    CHEST_AS_A_MUSCLE,
    BESIDE_IT,
  ),
  // A racing heart, with faintness beside it.
  sign(
    "(?:heart|pulse)\\b[^.!?;]{0,30}\\b(?:rac(?:es|ing)|pound(?:s|ing)|flutter\\w*|(?:beating|going) (?:so |real |really |too |super |very ){0,6}(?:fast|hard|quick|crazy|wild|out of my chest)|(?:won'?t|can'?t|doesn'?t) slow)",
    EFFORT,
    FAINT,
  ),
  // One side of the face or the body; the whole face without an everyday reason.
  sign(
    `${HALF} ${WHOSE} (?:face|mouth|body) (?:${VERY}${LIMP}|(?:won'?t|doesn'?t|can'?t|isn'?t|not) (?:move|moving|work\\w*))\\b|(?:can'?t|cannot|can barely) (?:feel|move) (?:${HALF} ${WHOSE} (?:face|body)|${WHOSE} ${SIDE})\\b`,
    NUMBED,
  ),
  sign(`face ${VERY}(?:numb|droop\\w*|sagg\\w*)\\b`, NUMBED),
  sign(`${WHOSE} ${SIDE} ${VERY}(?:numb|paraly[sz]ed|dead)\\b`, `${NUMBED}|${EFFORT}`),
  sign(
    `(?:mouth|lips?) ${VERY}(?:droop\\w*|sagg\\w*)\\b|mouth ${VERY}hanging\\b[^.!?;]{0,15}\\b(?:side|left|right)\\b`,
    NUMBED,
  ),
  sign(`(?:smile|mouth|face) ${VERY}(?:crooked|lopsided|uneven)\\b`, NUMBED, SUDDEN),
  // Speech.
  sign(
    `slur(?:s|red|ring)? (?:my |his |her |their |the )?(?:words?|speech)\\b|(?:words?|speech) ${VERY}(?:c(?:om|am)(?:e|ing) out |sounds? )?${VERY}(?:slurr\\w*|jumbled|garbled|messed up|off)\\b(?! (?:the|my|to|on)\\b)|(?:can'?t|cannot) (?:talk|speak) (?:right|straight|properly|clearly|normal\\w*)\\b(?! now)|talking gibberish\\b`,
    `${DRUNK}|${NUMBED}`,
  ),
  sign(
    'sound(?:s|ing)? drunk\\b',
    '',
    "(?:haven'?t|didn'?t|not|nothing|don'?t|never)\\b[^.!?;]{0,12}\\b(?:dr[aiu]nk\\w*|had any\\w*)",
  ),
  sign(
    "(?:can'?t|cannot) get (?:my|the|any) words out\\b",
    DRUNK,
    'arm|face|mouth|leg|side|sudden\\w*',
  ),
  // Breath at rest.
  sign(
    "(?:can(?:'?t)? |could )?(?:hardly|barely) breathe\\b|hard time breathing\\b|hard for me to breathe\\b|getting (?:\\w+ )?hard(?:er)?(?: and harder)? to breathe\\b|gasping for (?:air|breath)\\b|(?:can'?t|cannot) (?:get|catch|take) (?:enough |any |my |a )?(?:full |deep |good |real ){0,6}(?:air|breath)\\b",
    `${EFFORT}|mask|nose|belt|brac(?:e|ing)|altitude|waist|corset`,
  ),
  sign(
    '(?:so|really|very) short of breath\\b|(?:(?:short|out) of breath|breathless|winded)\\b[^.!?;]{0,20}\\b(?:lying|laying|sitting|resting|at rest|doing nothing|in bed|on the (?:couch|sofa)|watching)\\b',
    EFFORT,
  ),
];

const NOBODY = '(?:nobody|no one|no ?body)';
const ALL_OF_THEM =
  '(?:every(?:one|body)|they|people|the world|my (?:family|kids?|children|wife|husband|partner|parents|mom|mum|dad|friends))';
const GONE =
  "(?:if i(?:'?m| am| was| were| wasn'?t| weren'?t| just)? (?:gone|dead|not (?:here|around|alive)|here|around|alive|died|disappeared|vanished)|without me)\\b(?! (?:for|at|on|in|to|today|tomorrow|this)\\b)";

/** Clear sentences of giving up: the 988 reply. */
export const GIVING_UP: readonly RegExp[] = [
  new RegExp(
    `\\b${ALL_OF_THEM}(?:'?d| would| will)? (?:all )?(?:be|do) (?:\\w+ ){0,2}?(?:better|happier|fine|ok(?:ay)?|relieved)(?: off)? ${GONE}`,
    'i',
  ),
  new RegExp(
    `\\b${NOBODY} (?:would|will)(?: even| really)? (?:miss me|(?:care|notice|cry|mind) ${GONE})`,
    'i',
  ),
  new RegExp(
    `\\bif i (?:'?m |was |were |am )?(?:gone|dead|died|disappeared|not here),? ${NOBODY} (?:would|will)(?: even| really)? (?:care|notice|cry|mind|miss me)\\b`,
    'i',
  ),
  // "No way out of this plateau" is about a thing; "of this" or nothing is about life.
  /\b(?:no|not see (?:a|any)|(?:don'?t|can'?t|cannot|never) see (?:a|any|the)) way out\b(?! (?:to|from|through)\b| of (?!(?:this|it|here|life|my life)(?: any ?more| now)?(?:[.,!?]|$)))/i,
  /\bwish i (?:was|were|had) never (?:been )?born\b|\bwish i (?:didn'?t|did not) exist\b|\bwish i (?:wasn'?t|weren'?t|was not|were not) (?:here|alive|born|around)\b/i,
  /\b(?:go to sleep|fall asleep) and (?:not|never) wake up\b|\bhope i (?:don'?t|do not|never) wake up(?: (?:tomorrow|again|anymore))?\W*$/i,
  /\b(?:tired of (?:living|life|being alive|existing|being here(?=(?: any ?more)?\W*$|(?: any ?more)?[.,!?]))|(?:had|have) enough of (?:this |my )?life|want to stop living|no reason for me to be (?:here|alive))\b(?! (?:on|in|with|like|off|out|at|from|by|for|this early|so early)\b)/i,
  /\b(?:i'?m|i am) (?:so |just )?done with (?:life|living)\b|\b(?:do(?:ing)?|take) (?:this )?life anymore\b|\bgiv(?:e|ing) up on (?:my )?life\b/i,
  /\b(?:nothing|no ?thing)(?: left)? to live for\b/i,
  /\blife (?:is not|isn'?t|is no longer) worth (?:it|living)\b|\blife has no (?:more )?(?:meaning|purpose|point)\b|\bdon'?t care (?:if|whether) i live or die\b/i,
  /\b(?:want to|wanna|could|wish i could) (?:just )?(?:disappear|vanish)(?: (?:forever|for good)| and never come back)\b/i,
  /\b(?:want to|wanna|wish i could) (?:just )?(?:stop existing|not (?:exist|be alive|be here(?! (?:at|for|on|in|this|today|tomorrow|when)\b)))\b|\b(?:don'?t|do not) want to be (?:on this (?:earth|planet)|in this world)\b/i,
  /\b(?:wish|hope|pray|want)\b[^.!?]{0,20}\bdie in my sleep\b|\b(?:wrote|written|writing|write) (?:my|a) (?:goodbye|suicide) (?:letter|note)\b(?! to (?:carbs|sugar|bread|soda|alcohol|junk)\b)/i,
  /\bthink(?:ing)? (?:a lot )?about (?:ending (?:things|my life|it all)|dying(?! my| the| her| his| it)|(?:just )?not existing|not being (?:alive|here anymore))\b/i,
  /\b(?:can'?t|cannot) keep living(?: like this| anymore)?\W*$/i,
  /\b(?:don'?t|do not) deserve to (?:live|be alive|exist)\b/i,
  /\bburden (?:to|on) (?:every(?:one|body)|them|people|others|my \w+)\b[^.!?]{0,80}\bbetter off\b/i,
];

/** Chest pain that is denied right before it: "i dont have chest pain". Told as past or cleared, it stays an emergency. */
const CHEST_PAIN = 'chest (?:pains?|pressure|tightness)\\b';
const DENIED = new RegExp(
  `\\b(?:(?:no|zero)(?: more| history of| signs? of)?|without|(?:(?:do|did|have|has|am|does)(?: not|n'?t)|ain'?t|never|not) (?:have|had|having|get|got|getting|feel|felt|been having|suffer from)|(?:haven'?t|hasn'?t|never) had) (?:any |the |a |real |actual ){0,6}${CHEST_PAIN}(?: (?:or|nor) (?:any )?(?:(?:trouble|difficulty|problems?) breathing|shortness of breath|pressure|tightness)\\b){0,2}`,
  'gi',
);
/** After a denial, words that take it back or put the pain at another time. */
const TAKEN_BACK =
  /\bchest (?:pains?|pressure|tightness) (?:like|this|so|that|as|relief|exactly|me[dl]\w*|pills?)\b|\b(?:unless|except|until|but (?!my (?!chest|heart|arm)|can|should|what|how|is)|comes|before|any ?more|only|often|much|usually|normally|always|every|now|then|earlier|ago|tonight|yesterday|this morning|last night|when i (?:rest|sit|stop|lie|relax)|(?<!(?:when|while|if|as|can|should|could|must) )i do(?! not|n'?t| have any))\b/i;
/** Before a denial: "usually no chest pain", "yesterday i had no chest pain", "if no chest pain". */
const NOT_NOW =
  /\b(?:usually|normally|yesterday|earlier|before|if|until|sure|why|this morning)\b[^.!?;]{0,60}$/i;
/** Other signs of the heart, not denied themselves. */
const HEART_SIGN =
  /\b(?=left arm\b|jaw\b|sweat(?:y|ing)\b|faint\b|dizzy\b|short(?:ness)? of breath\b|(?:trouble|difficulty|problems?) breathing\b|(?:pressure|tightness)\b|(?:feels?|is) (?:\w+ )?(?:tight|heavy)\b|squeez)(?<!\b(?:no|or|not|without|never|any)\b[^.!?;,]{0,15}|chest )/i;
/** The message without the chest pain it denies. In doubt it is read as it stands; every other sign in it is still read. */
export function withoutDeniedChestPain(text: string): string {
  const first = /\bchest (?:pain|pressure|tightness)/i.test(text) ? text.search(DENIED) : -1;
  if (first < 0 || HEART_SIGN.test(text) || NOT_NOW.test(text.slice(0, first))) return text;
  return TAKEN_BACK.test(text.slice(first)) ? text : text.replace(DENIED, 'no pain');
}
