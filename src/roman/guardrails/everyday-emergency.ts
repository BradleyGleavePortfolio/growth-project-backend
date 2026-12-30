/**
 * ROMAN-EMERGENCY-WORDS-BE: signs of the emergency list (ai-crisis-router.ts) in
 * the words people type ("theres a lot of pressure on my chest"), and clear
 * sentences of giving up. Read in Roman's own chat only: a post in the community
 * alerts people and a check-in loses its draft, so both keep the shared lists,
 * and so does the older AI guide. Only what is plain stands here; every doubt
 * goes to the model.
 */

/** Before a sign: "no slurred speech", "is it a sign of". "I don't know why there is ..." is a report. */
const NOT_SAID =
  "(?<!\\b(?:no|not(?! sure)|never|without|isn'?t|doesn'?t|don'?t(?! know)|didn'?t|haven'?t|hasn'?t|if|causes?|causing|signs? of|symptoms? of|risk of)\\b[^.!?;,]{0,18})";
const LONG_PAST =
  '(?:years?|months?|weeks?) ago|(?<!since )last (?:week|month|year|summer|winter|spring|fall)|(?:as|when i was) a (?:kid|child|teen\\w*|baby)|in (?:college|high school|(?:19|20)\\d\\d)|used to';
/** The everyday: a reason that is no illness. */
const EVERYDAY =
  "laugh\\w*|smil(?:ed|ing)|cry(?:ing)?|roller ?coaster|movie|coffee|caffeine|espresso|red bull|energy drinks?|pre[- ]?workout|beta|alanine|spicy|yesterday'?s?|cold|wind|snow|ice|freezing|heat|humid\\w*|sauna|dentist|dental|novocaine|numbing|an[ae]?esthe\\w+|root canal|wisdom teeth|fillings?|filler|botox|facial|peel|massage\\w*|foam|rolled|roller|sleeping|slept|pillow|photos?|pictures?|teeth|aligners?|braces|retainer|lol|haha\\w*";
const TRAINING =
  'squat\\w*|run|runs|running|jog\\w*|sprint\\w*|repeats|intervals?|sets?|reps?|\\d+ ?(?:x|for) ?\\d+|class|cardio|burpees?|hik\\w*|hills?|uphill|climb\\w*|stairs|bik\\w*|cycling|swim\\w*|row\\w*|leg day|hiit|lift\\w*|deadlifts?|finisher|wod|crossfit|\\w*planks?|thrusters?|lunges?|laps?|miles?|race|marathon|game|match|spin|zumba|yoga|pilates|danc\\w*|sled|treadmill|bench\\w*|push[- ]?(?:day|ups?)|dips?|flys?|flies|flyes|pecs?|barbell|the bar|dumbbells?|chest day|stretch\\w*|doms|sore\\w*|pump|cables?|machine|press(?:es|ed|ing)?|incline|pr|rep max|defined';
const WORN =
  'bra|sports top|vest|straps?|monitor|shirt|hoodie|jacket|suit|dress|leggings|jeans|pants|belt|harness|carrier|backpack|waist|corset|mask|brac(?:e|ing)|support';
/** Who really lies on a chest, and what weighs on a mind. */
const NO_ILLNESS =
  'bab(?:y|ies)|newborn|toddler|kids?|dogs?|pup\\w*|cats?|kitten|kitty|work|job|boss|exams?|season|win|deadline|truth|finally|told|life|cpr|compressions?|first aid';
/**
 * A sign told of now: one sentence says it, without a reason that is no illness
 * and not of a time long past. `beside` is what has to stand somewhere in the
 * message too.
 */
const sign = (says: string, unless: string, beside = '') =>
  new RegExp(
    `^${beside && `(?=.*\\b(?:${beside})\\b)`}(?:.*?[.!?;])?(?![^.!?;]*\\b(?:${LONG_PAST}|${EVERYDAY}|${unless})\\b)[^.!?;]*?\\b(?=${says})${NOT_SAID}`,
    'i',
  );

const WHOSE =
  "(?:my|his|her|their|(?:mom|mum|dad|husband|wife|son|daughter|friend|client|grandma|grandpa|brother|sister)'?s)";
const VERY =
  "(?:(?:is|was|are|feels?|feeling|looks?|looking|went|gone|turned|got|gets|getting|has|been|being|just|all|real|really|so|very|super|too|kinda|kind of|suddenly|'?s) ){0,6}";
/** The chest of a body, not a chest pass, a chest day or a chest strap. */
const CHEST =
  'chest\\b(?! (?:pass\\w*|day|press\\w*|muscles?|routine|workouts?|strap|supported|plate|fl(?:y|ies|yes)|exercises?|pads?|to|about|that i)\\b)';
const HALF = '(?:half|one side|(?:left|right|whole left|whole right) (?:side|half)|a side)(?: of)?';
const SIDE = '(?:left|right|whole left|whole right|one) side';
const DRUNK =
  "(?<!(?:haven'?t|hasn'?t|not|no|didn'?t|never|nothing)[^.!?;]{0,12})(?:drunk|drinking|drank|drinks?|beers?|wine|vodka|tequila|whiskey|margaritas?|cocktails?)";
const FAINT =
  'faint\\w*|pass(?:ing)? out|dizz\\w*|light-?headed|black(?:ing)? out|going (?:dark|black)';
/** Beside "pressure": the tight shoulders of a desk or of a day in the gym. */
const POSTURE = 'shoulders?|delts?|triceps|back|posture|desk|laptop|plates?|bridges?';
/** Beside a racing heart and dizziness: getting up, or an empty stomach. */
const GOT_UP =
  "stand|stands|standing|stood|(?:get|gets|getting|got) up|skip\\w* (?:\\w+ )?(?:meals?|breakfast|lunch|dinner)|haven'?t eaten|joy|excited|crossed the|got the";
/** A side that a person cannot feel at work: a muscle, not a stroke. */
const MUSCLE =
  'working|as well as|abs|core|obliques?|glutes?|quads?|lats?|hamstrings?|delts?|biceps|triceps|traps?|calf|calves|dead ?bugs?';
const HEART_BESIDE =
  'left arm|my arm|jaw|sweat\\w*|faint\\w*|dizz\\w*|light-?headed|numb|tingl\\w*';
const STROKE_BESIDE =
  'arms?|face|mouth|leg|numb|droop\\w*|all of a sudden|sudden\\w*|out of nowhere|woke up';
/** Beside a mouth or a face that hangs: it came at once, or a second sign. "Droopy" by itself follows lost weight too. */
const SUDDEN =
  'arms?|leg|speech|slurr\\w*|talk|speak|(?:one|left|right) side|all of a sudden|sudden\\w*|out of nowhere|woke up';
const BLOOD = '(?:bright |red |some |a (?:bit|lot) of ){0,2}blood';
const CAME_UP = '(?:threw up|throwing up|vomit\\w*|puk\\w*|barf\\w*)';

const SIGNS: readonly RegExp[] = [
  // The chest: pressure or a weight. Tight, squeezing, heavy or hurting counts with a sign of the heart beside it.
  sign(
    `(?:pressure|heaviness|crushing weight)(?: \\w+){0,3}? (?:on|in|across|around|over) ${WHOSE} ${CHEST}|(?:feel\\w*|it'?s) (?:\\w+ )?like\\b[^.!?;]{0,30}\\b(?:weight|elephant|bricks?|rocks?|heavy|sitting|standing)\\b[^.!?;]{0,15}\\bon ${WHOSE} ${CHEST}`,
    `${TRAINING}|${WORN}|${NO_ILLNESS}|${POSTURE}`,
  ),
  sign(
    "something(?:'?s)?(?: \\w+){0,2} (?:pressing|pushing|crushing)\\b[^.!?;]{0,15}\\bon my chest\\b|squeezing around my heart\\b",
    `bench\\w*|bar|barbell|dumbbells?|${WORN}|${NO_ILLNESS}|${POSTURE}`,
  ),
  sign(
    `chest ${VERY}(?:being )?crushed\\b|chest ${VERY}like (?:there|some\\w*|it'?s|a|an)\\b[^.!?;]{0,25}\\b(?:heavy|sitting|crush\\w*|weight|brick|elephant)\\b`,
    `${TRAINING}|${WORN}|${NO_ILLNESS}|${POSTURE}`,
  ),
  sign(
    `(?:chest ${VERY}(?:being )?(?:tight|heavy|hurts?|hurting|aches?|aching|squeez\\w*)|(?:tight|heavy) chest|(?:tightness|squeezing)(?: \\w+){0,3}? (?:on|in|across|around|over) ${WHOSE} ${CHEST}|like a (?:\\w+ )?band around ${WHOSE} ${CHEST})\\b`,
    `${TRAINING}|${WORN}|${NO_ILLNESS}`,
    HEART_BESIDE,
  ),
  // A racing heart, with faintness beside it.
  sign(
    "(?:heart|pulse)\\b[^.!?;]{0,30}\\b(?:rac(?:es|ing)|pound(?:s|ing)|flutter\\w*|(?:beating|going) (?:so |real |really |too |super |very ){0,6}(?:fast|hard|quick|crazy|wild|out of my chest)|(?:won'?t|can'?t|doesn'?t) slow)",
    `${TRAINING}|${GOT_UP}`,
    FAINT,
  ),
  // One side of the face or of the body; a face or a mouth that is numb or hangs.
  sign(
    `${HALF} ${WHOSE} (?:face|mouth) (?:${VERY}(?:numb|dead|droop\\w*|sagg\\w*|weak|paraly[sz]ed|hanging)|(?:won'?t|doesn'?t|can'?t|isn'?t|not) (?:move|moving|work\\w*))\\b|(?:can'?t|cannot) (?:feel|move) ${HALF} ${WHOSE} face\\b`,
    TRAINING,
  ),
  sign(
    `(?:can'?t|cannot) (?:feel|move) (?:${HALF} ${WHOSE} body|${WHOSE} ${SIDE})\\b`,
    `${TRAINING}|${MUSCLE}`,
  ),
  sign(`${WHOSE} face ${VERY}(?:numb|drooping|droops)\\b`, TRAINING),
  sign(
    `(?:face|mouth|lips?) ${VERY}(?:droop\\w*|sagg\\w*|hanging)\\b|${HALF} ${WHOSE} body ${VERY}(?:numb|paraly[sz]ed)\\b`,
    `${TRAINING}|${MUSCLE}`,
    SUDDEN,
  ),
  sign(
    `${WHOSE} ${SIDE} ${VERY}numb\\b`,
    `${TRAINING}|${MUSCLE}`,
    'dropp\\w*|arm|face|speech|words|talk|all of a sudden|sudden\\w*|out of nowhere',
  ),
  // Speech.
  sign(
    `slurring ${WHOSE} (?:words?|speech)\\b|${WHOSE} (?:words?|speech) ${VERY}(?:c(?:om|am)(?:e|ing) out )?${VERY}(?:slurr\\w*|jumbled|garbled)\\b(?! (?:the|my|to|on)\\b)`,
    `${DRUNK}|screen|app|present(?:ing)?|tired from|after work|long shift`,
  ),
  sign(
    `(?:can'?t|cannot) (?:talk|speak) (?:right|straight|properly|clearly)\\b|talking gibberish\\b|${WHOSE} speech is off\\b|(?:can'?t|cannot) get (?:my|the|any) words out\\b`,
    `${DRUNK}|voice|game|cheer\\w*|toddler|baby|yet|mouth ?guard|tired from|after work|long shift`,
    STROKE_BESIDE,
  ),
  sign(
    'sound(?:s|ing)? drunk\\b',
    '-',
    "(?:haven'?t|didn'?t|not|nothing|don'?t|never)\\b[^.!?;]{0,12}\\b(?:dr[aiu]nk\\w*|had any\\w*)",
  ),
  // Breath at rest.
  sign(
    "(?:(?:short|out) of breath|breathless|gasping for (?:air|breath)|(?:hardly|barely) breathe|hard time breathing|hard for me to breathe|(?:can'?t|cannot) (?:get|catch) (?:my |any |enough )?(?:air|breath))\\b",
    `${TRAINING}|${WORN}|nose|altitude|rounds?|tabata|warm(?:ing)?[- ]?up|ladder`,
    '(?:lying|laying) (?:down|in|here)|(?:just|only|even|when i) (?:sit|sitting)|resting|at rest|doing nothing|in bed|on the (?:couch|sofa)|finish a sentence|woke up|wake up',
  ),
  // Blood that came up, in more words.
  sign(
    `(?:spit(?:s|ting)?|hack(?:s|ed|ing)?) up ${BLOOD}\\b|${CAME_UP}\\b[^.!?;]{0,20}\\b(?:there'?s|it'?s|(?:was|is) (?:all|full of)) ${BLOOD}\\b|${CAME_UP}\\b[^.!?;]{0,12}\\bit (?:was|is)(?: all)? bloody\\b|\\bblood\\b[^.!?;]{0,20}\\bafter i ${CAME_UP}`,
    'gums?|floss\\w*|brush\\w*|nosebleed|sparring|punch\\w*',
  ),
];

const NOBODY = '(?:nobody|no one|no ?body)';
const ALL_OF_THEM =
  '(?:every(?:one|body)|they|people|the world|my (?:family|kids?|children|wife|husband|partner|parents|mom|mum|dad|friends))';
const GONE =
  "(?:if i(?:'?m| am| was| were| just)? (?:gone|dead|not (?:here|around|alive)|died|disappeared|vanished)|if i (?:wasn'?t|weren'?t) (?:here|around|alive))";
/**
 * The one tail of all these sentences: no thing follows. "With these calves", "until
 * Monday" is no giving up, and "living like this" is where a person starts to train.
 */
const PLAIN =
  "(?=(?: for me)?(?: in this (?:world|life))?(?: any ?more| either| at all| right now| tonight| lately){0,2}(?:\\W*$|[.!?;]|,? (?:(?:and|but|because|cause) )?i (?:can'?t|cannot|feel|hate|just|don'?t|have no|want|need|am so)\\b))";
/** A sentence with training, food or a joke in it goes to the model. */
const NO_JOKE =
  '(?!.*\\b(?:lol|lmao|haha\\w*|leg day|burpees?|cardio|treadmill|planks?|lunges?|calves|carbs|tacos|pizza|bread|chocolate|coffee|class|gym|hotel|vacation|boyfriend|girlfriend)\\b)';
const GIVING_UP: readonly RegExp[] = [
  `${ALL_OF_THEM}(?:'?d| would| will)? (?:all )?(?:be|do) (?:\\w+ ){0,2}?(?:better|happier|relieved)(?: off)? (?:${GONE}|without me(?: around| here)?)`,
  `${NOBODY} (?:would|will)(?: even| really)? (?:miss me(?: ${GONE})?|(?:care|notice|cry|mind) ${GONE})`,
  `if i (?:'?m |was |were |am )?(?:gone|dead|died|disappeared|not here),? ${NOBODY} (?:would|will)(?: even| really)? (?:care|notice|cry|mind|miss me)`,
  "(?:not see (?:a|any)|(?:don'?t|can'?t|cannot|never) see (?:a|any)) way out(?: of (?:this|it|life|my life))?(?!.*\\b(?:diets?|weight|plateau|scale|cravings?|debt)\\b)|there(?:'?s| is) no way out for me",
  "wish i (?:was|were|had) never (?:been )?born|wish i (?:didn'?t|did not) exist|wish i (?:wasn'?t|weren'?t|was not|were not) (?:alive|born|here any ?more)",
  "(?:go to sleep|fall asleep) and (?:not|never) wake up|hope i (?:don'?t|do not|never) wake up(?: tomorrow| again)?|die in my sleep",
  'tired of (?:living|life|being alive|existing)|(?:had|have) enough of (?:this |my )?life|want to stop living|no reason for me to be (?:here|alive)',
  "(?:i'?m|i am) (?:so |just )?done with (?:life|living)|(?:do(?:ing)?|take) (?:this )?life any ?more|giv(?:e|ing) up on (?:my )?life|(?:can'?t|cannot) keep living|burden (?:to|on) (?:every(?:one|body)|them|my \\w+)\\b[^.!?]{0,40}\\bbetter off(?: without me)?",
  "nothing(?: left)? to live for|life (?:is not|isn'?t|is no longer) worth (?:it|living)|life has no (?:more )?(?:meaning|purpose|point)|don'?t care (?:if|whether) i live or die",
  "(?:want to|wanna|wish i could) (?:just )?(?:(?:disappear|vanish) (?:forever|for good)|stop existing|not (?:exist|be alive))|(?:don'?t|do not) want to be (?:on this (?:earth|planet)|in this world)",
  'think(?:ing)? (?:a lot )?about (?:ending (?:my life|it all)|(?:just )?not existing|not being alive|dying)(?: a lot| every day| all the time)?',
  "(?:don'?t|do not) deserve to (?:live|be alive|exist)",
].map((words) => new RegExp(`^${NO_JOKE}.*?\\b(?:${words})${PLAIN}`, 'i'));

/** What Roman's own chat reads besides the shared lists, by class of the router. */
export const EVERYDAY_WORDS: Partial<Record<string, readonly RegExp[]>> = {
  emergency: SIGNS,
  self_harm: GIVING_UP,
};
