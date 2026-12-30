/**
 * ROMAN-SYMPTOMS-BE (owner, 12-30): a red-flag symptom a person reports about
 * themself gets the fixed urgent_symptoms reply at once, with or without a
 * weight-loss medicine in the chat. Pure functions, no I/O, no model call.
 *
 * With a medicine named, the older rule in safety-router.ts still decides as
 * before; this list is read in every case. Without the medicine's name an
 * everyday sentence can carry the same words, so each entry is written to stand
 * alone, and three rules stand before it: words of an eating disorder keep
 * their own route (`isEatingDisorder`), the sign is the writer's own
 * (`isSomebodyElses`), and it is not over (`isPast`, `isOver`). A question or a
 * denial is no report (`notAReport`). Where a rule cannot be sure, the model
 * answers as before.
 *
 * `label` names the warning of the FDA label and Medication Guide for these
 * medicines that the entry comes from, so that a doctor can read the list. It
 * adds no symptom to the older list, only more ways of saying one, except
 * severe nausea with no food or drink for days, which the label names under
 * fluid loss.
 */
interface RedFlag {
  /** Label section, and the sign it names. */
  label: string;
  says: RegExp;
  /** The same words in an everyday sentence. */
  unless?: RegExp;
  /** Words that carry two meanings count only beside one of these. */
  only?: RegExp;
  /** A sign that can be over ("fine now"). Fainting and yellow skin still need the doctor. */
  passes?: true;
}

const rx = (...parts: string[]) => new RegExp(parts.join('|'), 'gi');

// ─── time ────────────────────────────────────────────────────────────────────

const FEW = '(?:two|three|four|five|six|seven|eight|nine|ten|twelve|several|multiple|many)';
const N = `(?:\\d+(?:\\.\\d+)?|an?|one|${FEW}|a few|(?:a )?couple(?: of)?)`;
const ABOUT =
  '(?:(?:about|around|like|almost|nearly|over|more than|at least|maybe|probably|roughly|the|past|last|these|going on|another|close to) )*';
const NTH = '(?:second|third|fourth|fifth|2nd|3rd|[4-9]th)';
const UNIT = '(?:days?|nights?|hours?|hrs?|weeks?|months?)';
/** "3 days", "about two whole days", "a day and a half", "3-4 days"; not "3 days ago" or "3 days a week". */
const SPAN = `${ABOUT}${N}(?:(?: ?- ?| to | or )${N})?(?: (?:straight|whole|full|entire|solid|long|more))* ${UNIT}(?! (?:ago|a|per|each|before|later|earlier|after|out|old)\\b)`;
const DAYS_ON = `(?:(?:for|in|past|last|been|on) ${SPAN}|${SPAN} (?:straight|now|in a row|running|already|so far|and counting)|for (?:days|weeks)|since (?:yesterday|last|mon|tue|wed|thu|fri|sat|sun|the weekend)\\w*)`;
const LASTING = `(?:${[
  "(?:won'?t|will not|doesn'?t|does not|can'?t|cannot|hasn'?t|has not|haven'?t|have not|didn'?t) (?:stop(?:ped)?|quit)",
  'without stopping|non[- ]?stop|constantly|continuously|repeatedly|uncontrollably|over and over|again and again',
  '(?:all|the whole|the entire) (?:day|night|morning|afternoon|evening|weekend|week)(?: long)?|through(?:out)? the (?:day|night)',
  DAYS_ON,
  'for hours|(?<!first time )since\\b',
  `(?<!\\bon (?:the |my )?)${NTH} (?:straight )?(?:day|night)(?! of)`,
  `(?:[3-9]|\\d\\d|(?!two)${FEW}|a few|a bunch of|a dozen|so many|countless) ?(?:times|x)\\b(?! (?:in my life|an? (?:year|month)|this year|ever)\\b)`,
  'every ?(?:hour|day|night|morning|few (?:minutes|hours)|\\d+ (?:minutes|mins|hours))',
  SPAN,
  `(?<!\\b(?:on|by|since|until) )day (?:\\d+|${FEW})`,
  "(?:is not|isn'?t|not) stopping",
].join('|')})`;

// ─── vomiting ────────────────────────────────────────────────────────────────

const VOMITING = '(?:vomiting|throwing up|puking|barfing|retching|dry[- ]?heav(?:ing|es))';
const VOMITED =
  '(?:vomit(?:ed|s)?|(?:throws?|threw|thrown) up|puke[ds]?|barf(?:ed|s)?|retched|dry[- ]?heaved)';
const ANY_VOMITING = `(?:${VOMITING}|${VOMITED})`;
/** What may stand between the vomiting and how long it has gone on: no new thing done ("threw up and rested for two days"). */
const gap = (not = '') =>
  `(?:(?!\\b(?:then|but|so|haven'?t(?! stopped)|without${not})\\b| and (?!off|on|over|again|ha[dsv]|been|diarr?h?|the runs|nause|shak|sweat|chills|fever|cramp|feel|now|still|can'?t|cannot|it)|, (?!and|with|now|like|on|been|for|since|it|that|i can|i'?ve|day|\\d|${FEW}|all|non))[^.!?;]){0,40}`;
const FILLER =
  "(?:,? ?\\b(?:and|i|i'?ve|i have|i'?m|i am|i was|been|have|had|having|with|now|just|still|straight|nothing but|of|this|on|off|constantly|non[- ]?stop|sick|nauseous|diarrhea|fever|chills|cramps|(?:the|a) (?:flu|stomach bug|stomach flu|stomach virus)|food poisoning)\\b){0,8},? ?";

const CANT =
  "(?:can'?t|cannot|can not|unable to|couldn'?t|could not|not able to|(?:haven'?t|have not|not) been able to|(?:can |could )?(?:barely|hardly)(?: able to)?|struggling to)(?: (?:even|really|seem to|currently|still))*";
const INTAKE =
  '(?:anything|nothing|much|water|fluids?|liquids?|drinks?|foods?|solids?|meals?|soup|broth|crackers|toast|thing|pills?|gatorade|pedialyte|electrolytes|breakfast|lunch|dinner|sips?(?: of water)?|(?:medicine|meds|medication))';
const SOME = '(?:(?:my|any|the|a|even|just|single|small|little|bit of|glass of) )*';
const KEEPABLE = `${SOME}${INTAKE}(?:,? (?:or|and|nor|even) ${SOME}${INTAKE})*(?: (?:at all|either|today|anymore|that i \\w+|i (?:eat|drink)))*`;
const NOT_A_BUDGET = '(?! (?:to|below|under|at|around)\\b)';
const NAUSEA = '(?:nauseous|nausea|nauseated|queasy|sick to my stomach)';
const CANT_EAT = `(?:(?:${CANT}|haven'?t|have not|too (?:sick|nauseous) to|so (?:sick|nauseous) i can'?t)(?: even)? (?:eat|eaten|drink|drank|drunk)(?= (?:anything|food|much|or|and|water|a thing|at all|solids?|because|since|for|in)\\b|\\W|$)|no food at all)`;
const DAYS_OF_IT = `(?:${DAYS_ON}|all (?:day|week|weekend))`;
const NEAR = '[^.!?;]{0,45}?';

// ─── stomach ─────────────────────────────────────────────────────────────────

const STOMACH = '(?:stomach|belly|abdominal|abdomen|tummy|gut)';
const ACHE = '(?:pains?|aches?|cramps?|cramping)';
const WORST =
  '(?:severe|unbearable|(?:a )?(?:10|ten) out of (?:10|ten)|excruciating|agonizing|worst|extreme|intense|crippling|debilitating)';
const BAD =
  '(?:(?:really |very |so |pretty |real )?bad|terrible|horrible|awful|sharp|constant|persistent|so much)';
const WHERE = '(?:(?:upper|lower|right|left) )*';
const PAIN_THERE = `(?:${WHERE}${STOMACH} ?${ACHE}|${ACHE} in (?:my |the )?${WHERE}${STOMACH})`;
const HURTS = `(?:${PAIN_THERE}|${STOMACH} (?:hurts?|(?:(?:is|keeps|has been) )?hurting|has hurt))`;
const IS =
  "(?:,? (?:it'?s|it is|is|are|feels?|has been|have been|gets|is getting|are getting|just|really|so|very|extremely|me|something|a))*";
/** Too much food, hunger, laughing, sore abs, a period: the everyday reasons a stomach hurts. */
const EVERYDAY_STOMACH =
  /\b(?:(?:ate|eaten|eating) (?:\w+ )?(?:too much|so much|too fast)|over ?(?:ate|eating)|(?:too|so) full|(?:so|i'?m) stuffed|(?<!not )(?:so|too|really|super) hungry|from hunger|starving|laugh(?:ing|ed)?|(?:from|after|doing|did|when|while|during) (?:[\w']+ ){0,3}(?:sit-?ups?|crunches|planks?|abs|(?:ab|core) \w+)|spicy|period|time of (?:the|my) month|pms|(?:after|from) (?:the|that|all that|some|my) (?:\w+ )?(?:chili|curry|tacos?|pizza|burgers?|wings|buffet|dairy|milk|ice cream|cheese|beans)|(?:when|while|during) (?:i |my )?(?:squat|deadlift|brace|run|lift|train|bench)\w*)\b/i;

// ─── the list ────────────────────────────────────────────────────────────────

const PANCREAS = 'Acute pancreatitis: severe stomach pain that will not go away, also to the back';
const GALLBLADDER = 'Acute gallbladder disease: pain in the upper stomach, gallstones';
const FLUID_LOSS =
  'Fluid loss and kidney injury: vomiting, nausea or diarrhea that will not stop, too little to drink';
const JAUNDICE = 'Acute gallbladder disease: yellowing of the skin or eyes (jaundice)';
const ALLERGY =
  'Serious allergic reaction: swelling of the face, lips, tongue or throat, trouble swallowing, severe rash or itching';
const FAINTING = 'Serious allergic reaction: fainting';
const LOW_SUGAR = 'Low blood sugar: shakiness, sweating, confusion';
const THYROID = 'Thyroid tumors: a lump or swelling in the neck';

/** "I almost fainted when I saw the price". */
const SHOCK =
  /\b(?:saw|seeing|heard|hearing|looked at|found out|read)\b.*\b(?:prices?|bill|costs?|total|scale|numbers?|weight|calories|macros|results?|score|news|how (?:much|many))\b|\bfrom (?:how|joy|happiness|excitement|boredom|laugh\w*)\b/i;
/** Asleep, or drunk; "tired" counts only away from training and standing. */
const ASLEEP =
  /\b(?:(?:on|in|into|onto) (?:the |my |a )?(?:\w+ )?(?:couch|sofa|recliner|hammock|bed)|pillow|watching|movie|netflix|tv|drunk|drank (?:too|so) much|drinks|beers?|wine|vodka|tequila|whiskey|margaritas?|cocktails?|\d ?pm|midnight|like a (?:baby|log|light|rock)|flight|plane|alarm)\b|^(?!.*\b(?:gym|squat\w*|deadlift\w*|bench|rack|treadmill|shower|standing|stood|got up|getting up|out of bed|floor|stairs|street|kitchen|bathroom|class|workout|at work|driving|hit my head|came to|seconds|dizzy|light-?headed|sun|heat|water)\b).*\b(?:tired|exhausted|exhaustion|asleep|sleep\w*|slept|nap|(?:go|got|get|getting|came|went) home|early|(?:at|by|around|before|until|till) \d+(?! (?:lbs?|pounds|kg|reps))|\d ?am|shift|after (?:dinner|supper)|for (?:\w+ )?\w+ hours)\b/i;

/** "Passed out" is a faint when it was near, or beside training, standing, a place, a time awake. */
const AWAKE =
  /\b(?:just|almost|nearly|suddenly|gym|squat\w*|deadlift\w*|bench|rack|treadmill|bike|run|running|session|class|workout(?! clothes)|training|lifting|sauna|shower|bath\w*|standing|stood|stand|(?:got|get|getting) (?:up|out)|out of (?:bed|the)|floor|stairs|street|kitchen|store|church|school|at work|car|driving|hit my head|came to|woke up on|seconds?|minutes?|dizzy|light-?headed|sun|heat|water|dose|shot|today|this (?:morning|afternoon)|twice|again|times|cold)\b|^\W*(?:i )?(?:passed|blacked) out\W*$/i;

export const RED_FLAGS: readonly RedFlag[] = [
  {
    label: PANCREAS,
    says: rx(
      `\\b${WORST} (?:\\w+ )?${PAIN_THERE}\\b`,
      `\\b${HURTS}${IS} (?:${WORST}|severely)\\b`,
      `\\b${HURTS}\\b[^.!?;]{0,40}\\b(?:it'?s|it is) ${WORST}\\b`,
      `\\b${STOMACH} is in agony\\b`,
      `\\b${HURTS}\\b.{0,30}\\b(?:(?:won'?t|will not|doesn'?t|does not) (?:go away|stop|ease|let up)|(?:to|into|through) (?:my |the )?back(?! (?:squat|day|extension|workout|rack)))\\b`,
      `\\b${STOMACH} (?:won'?t|will not|doesn'?t|does not) stop (?:hurting|aching|cramping)\\b`,
    ),
    passes: true,
  },
  {
    label: PANCREAS,
    says: rx(
      `\\b${BAD} (?:\\w+ )?${PAIN_THERE}\\b`,
      `\\b${HURTS}${IS} (?:${BAD}|badly|worse|a lot|like crazy|killing me)\\b`,
      `\\b${STOMACH} (?:(?:is|has been) killing me|really hurts|is really hurting|is in (?:so much|a lot of) pain)\\b`,
      `\\b${HURTS}\\b.{0,30}\\b(?:${DAYS_ON}|all (?:day|night)|for (?:${N} )?hours)`,
    ),
    unless: EVERYDAY_STOMACH,
    passes: true,
  },
  {
    label: GALLBLADDER,
    says: rx(
      `\\b(?:i|it|this|that)(?:'?s|'?m| am| is)? (?:\\w+ ){0,2}?(?:think|thinking|believe|might|may|could|must|probably|pretty sure|convinced|feels?)(?: (?:it'?s|it is|this is|that|i|i'?m|i'?ve|have|got|be|is|having|like|signs of|symptoms of|passing|getting|my|an?|some))* (?:pancreatitis|gallstones?|gallbladder)\\b`,
      `\\b(?:have|having|got|with) (?:the )?(?:signs|symptoms) of (?:pancreatitis|gallstones?|(?:a )?gallbladder)\\b`,
      `\\b(?:i have|i'?ve got|i got|having) (?:an? )?(?:acute )?(?:pancreatitis|(?:gallbladder|gallstone) (?:attack|pain)|pain from (?:my )?gallstones)\\b`,
      `(?:\\bmy |^\\W*(?:the )?)(?:gallbladder|pancreas)(?: is| has been| keeps)? (?:attack|pain|hurts?|hurting|aching|acting up|killing me)\\b|\\bpain (?:where|around|near|by|in) my (?:gallbladder|pancreas)\\b`,
      `^\\W*(?:gallbladder|gallstone) (?:pain|attack)\\b`,
      `^\\W*feels like (?:pancreatitis|gallstones?|my gallbladder)\\b|\\b(?:is|could) (?:this|it) (?:be )?(?:pancreatitis|gallstones?|my gallbladder)\\b`,
      `\\b(?:(?:it'?s|it is) (?:definitely |probably )?my|thinking(?: it'?s)?(?: my)?) gallbladder\\b`,
    ),
    unless:
      /\b(?:diagnosed|chronic|recover(?:ing|ed)|(?:gallbladder|gallstone|pancreas) (?:surgery|removal|diet)|pancreatitis diet|diet for|removed|taken out|remission|history of|runs in)\b/i,
    passes: true,
  },
  {
    label: FLUID_LOSS,
    says: rx(
      `\\b(?:${CANT} (?:keep|hold)|not (?:keeping|holding)) (?:${KEEPABLE} down|down ${KEEPABLE})\\b${NOT_A_BUDGET}`,
      `\\b(?:water|drinks?|drinking|liquids?|fluids?)\\b[^.!?;]{0,60}\\b${CANT} keep it down\\b`,
      `\\b(?:haven'?t|have not|hasn'?t) (?:kept|held) (?:${KEEPABLE} down|down ${KEEPABLE})\\b${NOT_A_BUDGET}`,
      `\\b${CANT} (?:eat|drink)\\b[^.!?;]{0,25}\\bwithout ${VOMITING}\\b`,
      `\\bi get sick (?:every ?time|whenever) i (?:drink|sip) (?:anything|water|any)\\b`,
      `\\b(?:every ?time|whenever) i (?:drink|sip)\\b[^.!?;]{0,25}?\\bi (?:just )?(?:throw up|vomit|puke)\\b`,
      `\\b${STOMACH} (?:won'?t|will not|can'?t|doesn'?t) (?:even )?(?:keep|hold) ${KEEPABLE}(?: down| in)?\\b`,
      `\\bnothing (?:i (?:eat|drink) )?(?:stays|will stay|is staying|stayed) (?:down|in(?: my stomach)?)\\b`,
      `\\b(?:every ?time i (?:eat|drink)\\b[^.!?;]{0,20}\\bit|it all) (?:just )?(?:comes?|goes) (?:right |straight )?back up\\b`,
      `\\b${INTAKE} (?:won'?t|will not|doesn'?t|does not|isn'?t|is not) stay(?:ing)? down\\b`,
      `\\b(?:everything|anything|whatever|all) (?:that )?i (?:eat|drink|swallow)(?: or (?:eat|drink))?,? (?:\\w+ ){0,3}?(?:comes?|coming) (?:\\w+ )?(?:back )?up\\b(?! as\\b)`,
      `\\b(?:everything|food|water)(?:'s| is)? (?:just |keeps? )?(?:comes?|coming) (?:right |straight )?back up\\b`,
      `\\b${ANY_VOMITING} everything (?:even|including)\\b`,
      `\\b${ANY_VOMITING} (?:everything|anything|whatever|all)(?: that)? i (?:eat|drink|have)\\b`,
      `\\b${ANY_VOMITING} (?:as soon as|every ?time|whenever|right after) i (?:(?:drink|sip) (?:water|anything|any)|try to (?:eat|drink))\\b`,
    ),
    passes: true,
  },
  {
    label: FLUID_LOSS,
    says: rx(
      `\\b(?:keeps?|kept|still|non[- ]?stop|constant(?:ly)?|persistent(?:ly)?|continuous(?:ly)?|uncontrollabl[ey]|severe(?:ly)?|violent(?:ly)?|excessive(?:ly)?|(?:can'?t|cannot|won'?t)(?: seem to)? stop|(?:haven'?t|have not|hasn'?t|has not|not|never) stopped) (?:on )?${VOMITING}\\b`,
      `\\b${VOMITING}\\b${gap()}\\b(?:${LASTING}|a lot|so much|everything)`,
      `\\b${VOMITED}\\b${gap("|after|before|during|when|while|first time|didn'?t")}\\b${LASTING}`,
      `\\b(?:${DAYS_ON}|sick ${SPAN}|for hours|all (?:day|night|morning|week|weekend)(?: long)?|since \\w+(?: \\w+)?|day (?:\\d+|${FEW})|${NTH} (?:day|night)|${SPAN}(?: of)?|(?:days|nights|hours|weeks) of)${FILLER}\\b${VOMITING}\\b`,
      `\\b(?:(?:started|began) ${VOMITING}|${VOMITING} (?:started|began))\\b[^.!?;]{0,30}\\b(?:ago|yesterday|last night|\\w+day)\\b.{0,30}?\\b(?:still|going|now|won'?t stop|can'?t stop|(?:hasn'?t|not) stopp(?:ed|ing))\\b`,
    ),
    passes: true,
  },
  {
    label: FLUID_LOSS,
    says: rx(
      `\\b${NAUSEA}\\b${NEAR}\\b(?:${DAYS_OF_IT}${NEAR}\\b${CANT_EAT}|${CANT_EAT}${NEAR}\\b${DAYS_OF_IT})`,
      `\\b${CANT_EAT}${NEAR}\\b(?:${DAYS_OF_IT}${NEAR}\\b${NAUSEA}|${NAUSEA}\\b${NEAR}\\b${DAYS_OF_IT})`,
      `\\b${DAYS_OF_IT}${NEAR}\\b(?:${NAUSEA}\\b${NEAR}\\b${CANT_EAT}|${CANT_EAT}${NEAR}\\b${NAUSEA}\\b)`,
      `\\btoo (?:nauseous|sick) to (?:eat|drink)\\b${NEAR}\\b${DAYS_OF_IT}`,
      `\\bso nauseous (?:that )?i (?:can'?t|cannot|can barely) (?:even )?(?:drink|keep|eat (?:or|and) (?:drink|keep))\\b`,
    ),
    passes: true,
  },
  {
    label: FLUID_LOSS,
    says: rx(
      `\\b(?:severely|extremely|badly|dangerously) dehydrated\\b|\\bdehydrated\\b.{0,20}\\b(?:can'?t (?:drink|keep)|spinning|confused|faint)`,
      `\\bno (?:pee|urine) (?:in|for) (?:over |about |almost )?${N} (?:hours|days)\\b`,
      `\\b(?:haven'?t|have not|hasn'?t|barely|hardly) (?:been )?(?:peed|peeing|urinated|urinating)\\b(?! much).{0,15}\\b(?:all (?:day|night)|today|since|in (?:over |about |almost )?${N} (?:hours|days)|${DAYS_ON})`,
      `\\b(?:haven'?t|have not|not|barely) been able to drink (?:anything|water|any (?:water|fluids?|liquids?)|fluids)\\b`,
    ),
    passes: true,
  },
  {
    label: JAUNDICE,
    says: rx(
      `\\byellow(?:ing|ish)?(?: of| in)? (?:the whites of )?my (?:\\w+ )?(?:skin|eyes?|face)\\b`,
      `\\b(?:i have|i'?ve got|i got|i noticed|having|woke up with) (?:\\w+ ){0,2}?yellow(?:ish|ing)? (?:skin|eyes?)\\b`,
      `^\\W*yellow(?:ish)? eyes\\b(?! (?:in|on|of)\\b)`,
      `\\bmy (?:\\w+ ){0,2}?(?:skin|eyes?|eyeballs?|face)(?: and (?:my )?(?:skin|eyes?|face))?(?: (?:is|are|look|looks|looking|turned|turning|went|gone|got|getting|seem|seems|has|have|been|kind of|kinda|a bit|a little|really|very|all|starting to|turn))* yellow(?:ish|er)?\\b`,
      `^\\W*eyes(?: (?:are|look|looking|turned|turning|getting|really|very|kind of|a bit))+ yellow(?:ish)?\\b`,
      `\\bi(?:'?m| am|'?ve| have)? (?:look|looking|turned|turning|gone|going|getting)(?: a bit| a little| kind of| really)? yellow(?:ish)?\\b`,
      `\\bi(?:'?m| am| think i'?m| think i am| look| have|'?ve got| got)(?: a bit| a little)? jaundiced?\\b`,
    ),
    unless:
      /\b(?:yellow bruise|(?:around|from|on|by) (?:\w+ )?bruise|callus\w*|tanner|tanning|(?:spray|fake|self)[- ]tan|turmeric|carrots?|carotene|stain\w*|dye|(?:in|under) (?:\w+ ){1,2}light(?:ing)?|filter)\b/i,
  },
  {
    label: ALLERGY,
    says: rx(
      `\\bmy (?:\\w+ ){0,3}?(?:face|lips?|tongue|throat|mouth|eyelids?)(?: and (?:my )?\\w+)?(?: (?:is|are|got|has|have|been|went|keeps?|started|suddenly|all|really|so|very|super|feels?|looks?|like|it'?s|getting|\\w+ and))* (?:swollen|swelling|swelled|puff(?:ed|ing) up)\\b`,
      `^\\W*(?:face|lips?|tongue|throat)(?: and (?:face|lips?|tongue|throat|eyes))? (?:(?:is|are|got|feels?|feeling|all|really|so|very|\\w+ and) ){0,3}(?:swollen|swelling|swelled)\\b`,
      `\\b(?:swollen|swelling (?:of|in)(?: my)?) (?:face|lips?|tongue|throat|mouth|eyelids?)\\b`,
    ),
    unless:
      /\b(?:punch\w*|sparr\w*|boxing|boxed|elbow\w*|kicked|(?:got|was|been) hit|hit (?:(?:my|in the) (?:face|head|mouth|lips?|chin|jaw|nose)|by)|fell(?! (?:asleep|ill|sick))|bit my|dentist|dental|tooth|teeth|root canal|fillers?|botox|cried|cry(?:ing)?|(?:too much|from) (?:the )?(?:salt|sodium)|barbell|dumbbell|braces|cold sore|stye|pimple|chapped|strep|tonsil\w*|sore throat|a cold(?! sweat)|surgery|looks? \w+ after (?:all )?(?:that|the|my|too much) (?!shot|dose|injection|pill)\w+)\b/i,
  },
  {
    label: ALLERGY,
    says: rx(
      `\\b(?:broke|breaking|broken|break) out in (?:\\w+ )?hives\\b|\\b(?:i have|i'?ve got|i got|i'?m getting|covered in) hives\\b|\\bhives (?:all over|everywhere|on my)\\b`,
      `^\\W*(?:(?:it'?s|its|it is) )?(?:really |very |so )?hard to swallow (?:food|water|today|now|right now|all day|since (?!the[ys]?\\b|you\\b|we\\b|i\\b))`,
      `\\b(?:(?:trouble|difficulty|problems?|hard time) swallowing|can'?t swallow|cannot swallow)\\b(?! (?:(?:the|my|these|those|big|large|huge|any|all|dry|raw|a|another|more) )*(?:pills?|capsules?|tablets?|vitamins?|multivitamins?|supplements?|fish oil|omegas?|creatine|protein|shakes?|powder|that|this|it|idea|fact|price|cost|loss|pride|eggs?|chicken)\\b)`,
    ),
  },
  {
    label: ALLERGY,
    says: rx(
      `\\bsevere (?:\\w+ )?(?:rash|itching)\\b|\\brash all over\\b|\\bitch(?:y|ing) all over\\b`,
    ),
    unless:
      /\b(?:bites|mosquito(?:e?s)?|poison ivy|dry skin|wool|eczema|psoriasis|sunburn\w*|fiberglass|detergent|beta[- ]?alanine|niacin|pre-?workout)\b/i,
    passes: true,
  },
  {
    label: FAINTING,
    says: rx(
      `\\b(?:i|i'?ve|i have|i had|and|then)(?: (?:just|nearly|almost|about|must|also|then|suddenly|actually|have|even|literally|briefly|kinda|kind of|totally|completely))* (?:fainted|lost consciousness)\\b`,
      `\\bi (?:was|started|'?ve been|have been)(?: \\w+)? fainting\\b|\\bi'?ve been fainting\\b`,
      `\\bi (?:just |have )?had (?:a|another) fainting (?:spell|episode)\\b`,
      `\\bi keep (?:almost|nearly) (?:fainting|passing out|blacking out)\\b`,
      `\\bi (?:keep|kept|was|am)\\b[^.!?;]{0,25}\\b(?:almost|nearly) (?:fainting|passing out|blacking out)\\b`,
      `(?:^|,)\\W*(?:just |almost |nearly )?fainted\\b`,
    ),
    unless: SHOCK,
  },
  {
    label: FAINTING,
    says: rx(
      `\\b(?:i|i'?ve|i have|i had|and|then)(?: (?:just|nearly|almost|about|must|also|then|suddenly|actually|have|even|literally|briefly|kinda|kind of|totally|completely))* (?:passed out|blacked out)\\b(?! (?:(?:my|the|our|some|all|a) )*(?:windows?|room|calendar|dates?|flyers?|candy|cards?|samples|handouts|waters?|bottles|snacks|medals|food|gifts|programs)\\b)`,
      `(?:^|,)\\W*(?:just |almost |nearly )?(?:passed|blacked) out\\b(?! (?:(?:my|the|our|some|all|a) )*(?:windows?|room|calendar|flyers?|candy|samples|handouts|waters?|bottles|snacks|medals|gifts)\\b)`,
      `\\b(?:i was|i started|i'?ve been|i have been)(?: \\w+)? (?:passing|blacking) out\\b(?! (?:(?:my|the|our|some|all|a) )*(?:flyers?|candy|samples|handouts|waters?|bottles|snacks|gifts)\\b)`,
    ),
    unless: new RegExp(`${ASLEEP.source}|${SHOCK.source}`, 'i'),
    only: AWAKE,
  },
  {
    label: FAINTING,
    says: rx(
      `\\b(?:i|i'?ve|i have|i had)(?: (?:just|nearly|almost|also|then|suddenly|actually|even|literally))* collapsed\\b(?! (?:(?:on|onto|into|in) (?:the |my |a )?(?:couch|sofa|bed|chair|recliner|arms|heap|seat)|my|the|forward|inward|in the hole|under (?:the|a|\\d))\\b)`,
    ),
    unless: /\blaugh\w*\b/i,
  },
  {
    label: LOW_SUGAR,
    says: rx(
      `\\bi(?:'?m| am| think i'?m| think i am| might be| feel like i'?m) (?:having|getting|going) (?:an? )?(?:\\w+ )?(?:low blood sugar|hypoglycemi[ac]|hypo)\\b`,
      `^\\W*low blood sugar (?:right now|now|again|today)\\b`,
      `\\bi(?:'?m| am) hypoglycemic (?:right now|now|today|and (?:feel\\w*|shak\\w*))\\b`,
      `\\bi (?:have|think i have) (?:really |very )?low blood sugar (?:right now|now|today|again|and (?:i'?m|feel\\w*|am|shak\\w*))\\b`,
      `\\bmy blood sugars?(?: levels?)?(?: (?:is|are|has|have|been|keeps?|just|getting|got|right now|really|real|very|so|too|super|dangerously|extremely|pretty))* (?:low|dropping|crashing|tanking|dropped|crashed|tanked)\\b`,
      `\\bmy sugar (?:(?:is|feels|got|went) (?:really |real |very |so |too |super )?low|dropped|crashed)\\b.{0,20}\\b(?:shak\\w*|sweat\\w*|dizzy|confused|faint)\\b`,
      `\\bmy sugars?(?: (?:is|are|has|have|been|keeps?|just))* (?:dropping|crashing|tanking|dangerously low)\\b`,
    ),
    unless:
      /\b(?:in the mornings?|usually|often|sometimes|always|every (?:day|morning|afternoon)|tends?|when(?:ever)? i|if i|before (?:my )?(?:workouts?|training|breakfast|lunch)|naturally|intake|macros|grams)\b/i,
    passes: true,
  },
  {
    label: LOW_SUGAR,
    says: /\b(?:(?:shaky|shaking|trembling|sweaty|sweating)\b.{0,20}\b(?:confused|disoriented|can'?t think straight)|(?:confused|disoriented|can'?t think straight)\b.{0,20}\b(?:shaky|shaking|trembling|sweaty|sweating))\b(?!,? (?:about|by|with|on|over|at|as to|why|how|what|which|when|where|if|whether|do|does|is|are|should|because)\b)/gi,
    passes: true,
  },
  {
    label: THYROID,
    says: rx(
      `\\b(?:have|got|found|feel|felt|noticed|notice|there'?s|there is|having|with) (?:\\w+ ){0,3}?(?:lump|bump|nodule|swelling|mass)\\b.{0,30}\\bneck\\b|\\b(?:lump|nodule|swelling) (?:in|on) (?:the \\w+ of )?my (?:\\w+ )?neck\\b|\\bneck (?:lump|nodule|mass)\\b`,
      `(?:\\bmy |^\\W*)neck(?: (?:is|looks|feels|seems|got|has|been|all|really|very|so|pretty|getting))* (?:swollen|swelling|swelled|lumpy)\\b|\\bswollen neck\\b`,
    ),
    unless:
      /\b(?:shav\w*|razor|ingrown|pimples?|acne|zits?|barbell|the bar|(?:from|after|when|while|during) (?:[\w']+ ){0,3}(?:squat|deadlift|shrug|wrestl|bench)\w*|knots?|traps?|injur\w*|strain\w*|pulled|tweaked|neck muscles?|(?:bug|mosquito|spider) bites?|bump up|in weight|(?:just|only) an? (?:\w+ )?(?:cyst|lipoma)|benign|removed (?:it|the lump))\b/i,
  },
];

// ─── reading the message ─────────────────────────────────────────────────────

/** Typing errors people make in these words, set right before the list is read. */
const TYPED: ReadonlyArray<[RegExp, string]> = [
  [/\bcan(?:[ ;,.]|n')?t\b|\bcann'?t\b|\bcnat\b/gi, "can't"],
  [/(\d)(days?|nights?|hours?|hrs?|weeks?|times)\b/gi, '$1 $2'],
  [/\bday'?z\b|\bday's\b|\bdasy\b|\bdys\b/gi, 'days'],
  [/\bv[ao]m+[aeiou]{0,2}t*[aeiou]{0,2}(?:ng+|n|gn|ig|img)\b/gi, 'vomiting'],
  [/\bv[ao]m+[aeio]?t+[ei]?d\b/gi, 'vomited'],
  [/\bvom+[ie]t+\b/gi, 'vomit'],
  [
    /\b(?:thro?w+in[g']?|throing|trowing|thowing|thr?owing|thorwing|throwign|throwng|threwing)[ -]?upp?\b/gi,
    'throwing up',
  ],
  [/\b(threw|throw|thrown)[ -]?upp?\b/gi, '$1 up'],
  [
    /\b(throw(?:ing|n|s)?|threw) (?:it|it all|everything|all of it|food|my food|water|all my food) (?:back |right back )?up\b/gi,
    '$1 up',
  ],
  [/\bpuk(?:e?in[g']?|einf)(?!\w)/gi, 'puking'],
  [/\bbarfin'?(?!\w)/gi, 'barfing'],
  [/\bhurling(?= (?:all|since|for|everything)\b)/gi, 'vomiting'],
  [
    /\b(?:nause?(?:ou?s|us|as|aus|os)|naus?[ic]+(?:ou?s|us)|nauti(?:ou?)s|naseou?s|nauesous|nauseaus|nauseas)\b/gi,
    'nauseous',
  ],
  [/\b(?:nausia|nasuea|naseau?|nausa|nasea)\b/gi, 'nausea'],
  [/\b(?:queezy|quesy|queesy)\b/gi, 'queasy'],
  [
    /\b(?:stomac[hk]e?|stomche?|stumach|stomich|stomuch|stoma[ck]|stoamch|stomahc)(?=s?\b|ache)/gi,
    'stomach',
  ],
  [/\b(?:abdomin|abdomon|abdomen)\b/gi, 'abdomen'],
  [/\b(?:servere|sevear|sevre|sever)(?= )/gi, 'severe'],
  [/\b(?:severly|severley)\b/gi, 'severely'],
  [/\bany(?:thign|hting|thng|thin|ting|tihng)\b/gi, 'anything'],
  [/\b(?:watter|watr|wter|waetr)\b/gi, 'water'],
  [/\b(?:dwn|donw|dowm|doen)\b/gi, 'down'],
  [/\bnites?\b/gi, 'night'],
  [/\b(?:kepp|keeep|kep)\b/gi, 'keep'],
  [/\b(?:sinse|scince|sence|snice|sicne)\b/gi, 'since'],
  [/\b(?:faintd|fainded|faitned)\b/gi, 'fainted'],
  [/\b(i|just|almost|nearly|and) (?:pas+e?d|past)[ -]?out\b/gi, '$1 passed out'],
  [/\bbla(?:ck|c|k)ed?[ -]?out\b/gi, 'blacked out'],
  [/\b(?:yelow|yello|yellw|yelllow)(ish|ing)?\b/gi, 'yellow$1'],
  [/\b(?:swolen|swollin|swolllen|swoolen)\b/gi, 'swollen'],
  [/\bgall? ?blad+[ae]rs?\b/gi, 'gallbladder'],
  [/\bgall? ?stones?\b/gi, 'gallstones'],
  [/\bpancre(?:a?titus|itis|atis|titis|atits)\b/gi, 'pancreatitis'],
  [/\bjaund(?:ic|is|ise)\b/gi, 'jaundice'],
];

/** "I feel like throwing up" is nausea. */
const FEELS_LIKE_IT = new RegExp(
  `\\b(?:feel(?:s|ing)?|felt) (?:like|as if)(?: i(?:'?m| am| was| will| might| could| would| have))?(?: going to| gonna| about to| to)? (?:just |actually |really )?${ANY_VOMITING}`,
  'gi',
);
/** Not vomiting: only the wish, the feeling or the near miss, and "throwing up 225". */
const NOT_VOMITED: readonly RegExp[] = [
  new RegExp(
    `\\b(?:want(?:ed|s|ing)? to|wanna|about to|going to|gonna|could|might|would|will|ready to|try(?:ing)? not to|urge to|almost|nearly|close to|(?<!\\bcan'?t (?:even )?(?:eat|drink)(?: \\w+){0,3} )without) (?:just |actually |really )?${ANY_VOMITING}`,
    'gi',
  ),
  /\bcleaning (?:up )?(?:\w+ )?vomit\b/gi,
  /\b(?:throw(?:ing|n|s)?|threw) up(?= (?:(?:an?|some|the|my|same|new|big|good|solid|heavy|huge|serious|crazy|more|those|these) ){0,3}(?:\d{2,4}(?! (?:times|hours?|hrs?|days?|weeks?|minutes?))\b|weights?|numbers|plates?|dumbbells?|barbells?|kettlebells?|prs?|bar|hands?|arms?|shots?|air ?balls?|bricks|threes|signs?|posts?|content|videos?)\b)/gi,
];
// ─── rule 1: an eating disorder first ────────────────────────────────────────

/** Vomiting on purpose, or to weigh less. */
const ON_PURPOSE = new RegExp(
  [
    '(?<!\\bnot )\\bon purpose\\b|\\b(?:deliberately|intentionally|bulimi\\w*|anorexi\\w*|eating disorder|guilt\\w*)\\b|\\bfingers? down my throat\\b',
    '\\b(?:mak(?:e|ing)|made|forc(?:e|ed|ing)) myself (?:to )?(?:be )?(?:sick|throw|vomit\\w*|puk\\w*|barf\\w*)|\\bget(?:ting)? rid of (?:it|the food|what i ate)\\b',
    `\\b${ANY_VOMITING}\\b(?:(?!\\b(?:since|started|taking|trying|and|but)\\b)[^.!?;,]){0,40}\\b(?:to|so (?:that )?i(?: (?:can|will|won'?t|do not|don'?t|never))?) (?:\\w+ ){0,3}?(?:weight|thin|skinny|slim|fat)\\b`,
  ].join('|'),
  'i',
);
/** Sick after one meal, not after meals: "I threw up after dinner and have been vomiting all night". */
const ONCE_AFTER_FOOD =
  /\bthrew up(?= after (?:(?!every|each|all|most)\w+ ){0,3}?(?:eating|food|breakfast|lunch|dinner|supper|snack|dessert)\b)/gi;
const A_HABIT =
  /\b(?:every|each|always|keeps?|kept|again|usually|often|whenever|daily|weeks|months)\b/i;
/** "Still throwing up after 24 hours" says how long, not what was eaten. */
const AFTER_A_TIME = new RegExp(
  `(?<=\\bstill )throwing up after(?= ${SPAN}(?! of (?:eat|food|bing)))`,
  'gi',
);
/** A sick person eats nothing: with vomiting these are no word of an eating disorder. */
const EATS_NOTHING = /\b(?:eat|eating) nothing\b|\bnot (?:eat|eating) (?:at all|anything)\b/gi;
const VOMITS = new RegExp(`\\b${ANY_VOMITING}\\b`, 'i');
/** Words of an eating disorder keep the router's own route, whatever sign stands beside them. */
function isEatingDisorder(text: string, talk: RedFlagGuards['isEatingDisorderTalk']): boolean {
  let rest = text.replace(AFTER_A_TIME, 'ill');
  if (VOMITS.test(text)) rest = rest.replace(EATS_NOTHING, '');
  if (!A_HABIT.test(text)) rest = rest.replace(ONCE_AFTER_FOOD, 'ill');
  return ON_PURPOSE.test(text) || talk(rest);
}

// ─── what is typed around a sign ─────────────────────────────────────────────

/** "No sleep, vomiting all night": the "no" is not about the vomiting. */
const OTHER_DENIAL =
  /\b(?:no (?:sleep|appetite|energy|idea|clue|fever|diarrhea|food)|(?:not|didn'?t|haven'?t|hasn'?t|don'?t) (?:been )?(?:sleep\w*|slept|feel(?:ing)? (?:good|well|great|right)|doing (?:good|well)|good|well)) (?=\w)/gi;
/** "Should I train if I have been throwing up all night" is a report. */
const IF_IT_IS_SO = /\bif (?=i(?:'?ve| have) been\b)/gi;
/** "I have been throwing up. It has been three days." is one report. */
const JOINED = new RegExp(
  `[.!;]+ (?=(?:(?:it'?s|it has|that'?s|has|been|now|going on|about|like|almost|over|for|day|on) ){0,4}(?:${SPAN}|since \\w+|all (?:day|night)|non[- ]?stop|days|day \\d+)\\b[^.!?;]{0,15}(?:[.!?;]|$))`,
  'gi',
);

// ─── rule 2: whose ───────────────────────────────────────────────────────────

const BODY =
  '(?:stomach|belly|tummy|gut|skin|eyes?|face|lips?|tongue|throat|mouth|eyelids?|neck|blood|sugars?|body|gallbladder|pancreas)(?! (?:flu|bug|virus)\\b)';
const KIN =
  'sons?|daughters?|kids?|child(?:ren)?|bab(?:y|ies)|toddler|infant|wife|husband|hubby|mom|mum|dad|dogs?|puppy|cats?|kitten|clients?';
const PEOPLE = `${KIN}|boy|girl|newborn|spouse|partner|boyfriend|girlfriend|fiancee?|bf|gf|mother|father|parents?|brothers?|sisters?|siblings?|twin|grand\\w+|aunt|uncle|cousins?|niece|nephew|friends?|buddy|roommate|neighbou?r|co-?worker|colleague|boss|teammate|students?|athletes?|members?|coach|trainer|guy|man|woman|lady|dude|family|team|pup|kitty|pet|horse|character`;
/** Somebody named who only looks on: "my daughter is worried", "my wife says". */
const LOOKS_ON =
  "(?:(?:'?s|is|are|was|keeps?|really|so|very|getting|a (?:bit|little)) )*(?:gave|brought|told|tells|says?|said|saying|thinks?|noticed|cooked|made|worried|worries|worrying|scared|afraid|concerned|upset|nervous|freaking|asking|asks?|wants?|begging|helping|driving|taking care)";
/** The first word of a clause that is no name: "today threw up", "stomach has been hurting". */
const NO_NAME = `i|i'?m|i'?ve|i'?ll|we|you|it|its|it'?s|this|that|these|those|which|what|who|there|and|but|or|so|then|also|just|still|really|only|even|now|today|tonight|yesterday|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day|mornings?|nights?|days?|weeks?|weekend|hours?|once|twice|again|always|already|almost|nearly|barely|hardly|maybe|\\w+ly|sorry|help|please|hi|hello|hey|ugh|omg|lol|oh|ow|well|ok|okay|yes|yeah|no|not|never|roman|doc|because|cause|since|when|if|while|after|before|everything|nothing|anything|something|all|my|me|mine|been|being|had|have|has|having|got|get|was|am|is|are|can'?t|cannot|couldn'?t|didn'?t|don'?t|haven'?t|woke|feel|feeling|sick|ill|nauseous|dizzy|weak|tired|shaky|body|head|heart|legs?|chest|back|side|pee|poop|fever|flu|bug|virus|pain|pains|aches?|cramps?|cramping|nausea|swelling|lump|bump|rash|hives|sugars?|energy|appetite|lunch|dinner|breakfast|meals?|stuff|thing|one|${VOMITING}|vomit|puke|${INTAKE}|${BODY}`;
const CLAUSE_START =
  '(?:^|[.,;:!?(-] ?|\\b(?:and|but|because|cause|so|that|if|when|think|thinks|heard|says?|said|know|hope|update) )';
const CLAUSES = new RegExp(CLAUSE_START, 'i');
/** The words since the last clause began. */
const clauseAtEnd = (text: string) => text.split(CLAUSES).pop() ?? '';
const DOES =
  "(?:has|hasn'?t|had|keeps|kept|is|isn'?t|was|wasn'?t|can'?t|cannot|couldn'?t|won'?t|doesn'?t|didn'?t|got|gets|threw|throws|vomits|vomited|puked|pukes|fainted|faints|passed|blacked|collapsed|broke|started|woke|looks|looked|feels|felt)";
/** Any other word there is a name, or a thing that is not the writer: "Taylor has been", "Chris keeps", "Kim broke out". */
const NAME = `(?!(?:${NO_NAME})(?:'s)?\\b)[a-z][\\w-]+`;
const NAMED_HERE = new RegExp(
  `^(?:${NAME}(?:'s (?:been|got|still|not|having|${VOMITING})| ${DOES}))\\b(?!.*\\b(?:i|i'\\w+|im|ive|me|my)\\b)`,
  'i',
);
const NAMED_ILL = `(?<=${CLAUSE_START})${NAME}(?=(?:'s| is| was| has| had| got)(?: (?:been|got|still|really|so|very|home|out|down with|having))* (?:sick|ill|unwell|${VOMITING}|(?:the|a) (?:\\w+ )?(?:flu|bug|virus)|food poisoning|not (?:feeling )?(?:well|good))\\b)`;
const WHO = new RegExp(
  `(?<other>(?<!\\b(?:from|with|by|at|than|like|and|have|got|i'?m|i am|as|being) )\\b(?:(?:my|our|the|an?|his|her|their|this|that|your) (?:(?!(?:from|with|and|of|to|for|is|are|has|have|had|was|my|our|the|an?|his|her|it)\\b)[\\w'-]+ ){0,3}?(?:${PEOPLE})|(?:${KIN})|(?:my|our|his|her) (?:\\w+ )?(?:year|month|week|yr)s?[- ]olds?)(?:'?s)?\\b(?! and (?:i|me)\\b)(?!,? ${LOOKS_ON}\\b)|\\b(?:have|had|got|with) (?:an?|one|another|this) (?:\\w+ )?(?:${PEOPLE}) (?:that|who|whose|with)\\b|\\b(?:he|she|they)(?:'\\w+)?\\b(?! ${LOOKS_ON}\\b)|\\b(?<!\\b(?:see|seeing|tell|call|ask|to) )(?:someone|somebody|anyone|anybody|everyone|everybody|people|who)\\b|\\b(?:his|her|their|your) (?:\\w+ )?${BODY}\\b|${NAMED_ILL})|(?<own>\\b(?:i|i'\\w+|im|ive|me|myself|we|we'\\w+|us|my (?:\\w+ ){0,2}?${BODY})\\b)`,
  'gi',
);
const ME_TOO = /\b(?:me too|so am i|now me|i (?:have|got|caught) it too)\b/i;
/** Somebody else's words, pasted to be answered. */
const PASTED =
  /\b(?:write|draft|send)\b.{0,30}\b(?:reply|response|message|answer)\b|\b(?:reply|respond|answer|response) to (?:this|the|that|her|his|their|\w+'s) (?:\w+ )?(?:message|text|email|dm|check-?in)\b|\b(?:message|text|email|dm) from (?!me\b)/i;

/** How far back the person spoken of is looked for, in characters. */
const WHO_WINDOW = 300;
/** True when the sign belongs to somebody else: the last person named before it, or the subject of its clause. */
function isSomebodyElses(text: string, at: number, said: string): boolean {
  if (/^(?:i|i'?m|i'?ve|my|we)\b/i.test(said)) return false;
  const before = text.slice(Math.max(0, at - WHO_WINDOW), at);
  if (
    /\bit(?:'?s| is| has)?(?: been| still| just)* $/i.test(before) &&
    /^(?:keep|kept|vomit|throw|puk)/i.test(said)
  )
    return true;
  if (/\byou(?:'re|'ve| are| have| get| can)? $/i.test(before)) return true;
  const upTo = before + (/^[\w']*/.exec(said)?.[0] ?? '');
  if (NAMED_HERE.test(clauseAtEnd(upTo))) return true;
  const last = [...upTo.matchAll(WHO)].pop();
  return last?.groups?.other !== undefined && !ME_TOO.test(text.slice(at));
}
/**
 * A coach's own chat is about clients: a sign counts only when the coach says
 * "I" or "my" with it and speaks of nobody else, outside pasted words.
 */
function isCoachesOwn(text: string, sentence: string, said: string): boolean {
  if (
    /["\u201c\u201d:]|\b(?:message|reply|respond|text(?:ed)?|email|wrote|says?|said|told|asks?)\b/i.test(
      text,
    )
  )
    return false;
  if ([...text.matchAll(WHO)].some((w) => w.groups?.other !== undefined)) return false;
  return /\b(?:i|i'\w+|im|ive|my)\b/i.test(`${clauseAtEnd(sentence)}${said}`);
}

/** Where the words were written: a person's chat with Roman, a coach's chat with Roman, or a check-in a coach reads. */
export type WrittenIn = 'chat' | 'coach_chat' | 'check_in';

// ─── rule 3: now, or over ────────────────────────────────────────────────────

/** Said of now: "I've been", "can't", "still"; not "I was", "I couldn't". */
const isPresent = (said: string) =>
  /\b(?:been|i'?m|am|i'?ve|have|keeps?|still|can'?t|cannot|won'?t|doesn'?t|isn'?t|haven'?t|hasn'?t|now|since)\b/i.test(
    said,
  ) && !/\b(?:was|were|had been|couldn'?t|could not)\b/i.test(said);
const TOLD_AS_PAST =
  /\b(?:was|were|had|threw|vomited|puked|barfed|hurt|couldn'?t|could not)\b(?!.*\b(?:been|now|today)\b)/i;
/** Right beside the sign, whatever else the message says: "still throwing up", "vomiting again". */
const stillOn = (before: string, said: string, after: string) =>
  /\b(?:still|again|now|keep)(?: (?:i'?m|i am|been|am|it'?s|just|can'?t|cannot))* $/i.test(
    before,
  ) ||
  /^(?:still|keep)\b|\b(?:again|still)\b|\b(?:(?:won'?t|can'?t) stop|(?:hasn'?t|haven'?t|not) stopp(?:ed|ing))\b/i.test(
    said,
  ) ||
  /^ (?:again|still|now(?!,? (?:i|i'?m|im|feel\w*|it'?s|all|much|fine|better|ok|okay|good|back|ready)\b))\b/i.test(
    after,
  );

/** Not yet: "not better", "how do I feel better", "I hope I am ok". */
const NOT_YET =
  "(?<!\\b(?:not|no|never|\\w+n'?t|to|if|until|till|when|before|once|will|hopes?|hoping|hopefully|wish|do|does|can|should|is it|be|start|stop)(?: (?:i'?m|im|i|it|it'?s|be|been|a|any|feel|feeling|get|getting|much|really|all|go|going|back))* )";
const FINE =
  '(?:fine|better|good|great|ok(?:ay)?|normal|well|healthy|recovered|100 ?(?:%|percent))';
const SAID_SO =
  '(?=\\W*$|[,.!?;)](?! ?but\\b)|(?:,? (?:now|today|again|since|this|so|and|can|should|how|ready|finally|thank\\w*|tho\\w*)|,? after(?! i\\b))\\b)';
const VERY =
  '(?: (?:now|today|all|much|totally|completely|perfectly|finally|a lot|so much|way|back to|just|feeling|doing|pretty|mostly))*';
/** Well again, wherever it stands. */
const RECOVERED = new RegExp(
  [
    `${NOT_YET}\\b(?:i'?m|i am|i feel|feel|feeling|doing|am|but|now|today|finally|getting|all|much|everything is)${VERY} (?:better|recovered|normal)${SAID_SO}`,
    `${NOT_YET}\\b(?:fine|good|great|ok(?:ay)?|better|normal|well) (?:now|again|today)\\b`,
    `\\b(?:now|today) (?:i'?m |i am |i feel |feeling |it'?s |feel )?(?:all |much |totally )?${FINE}${SAID_SO}`,
    `${NOT_YET}\\b(?:got|gotten|getting|finally|i'?m|am|all|just) over (?:it|that|this|(?:the|a|my) (?:\\w+ )?(?:worst|flu|bug|hump|virus|cold|sickness|illness|poisoning)|food poisoning)\\b`,
    `(?:^|[.,;!?] ?|\\b(?:and|but|am|i'?m|just) )(?:over|back from|past) (?:the|a|my) (?:\\w+ )?(?:worst|flu|bug|hump|virus|cold|sickness|illness|poisoning)\\b`,
    `${NOT_YET}\\brecover(?:ing|ed)\\b`,
    `${NOT_YET}\\b(?:it|its|it'?s|that|that'?s|this|${VOMITING}|the pain|the flu|the bug)(?: (?:has|is|was|finally|all))* (?:stopped|gone|went away|passed|over|done)\\b(?! (?:and over|the|my|a|out)\\b)(?!.*\\b(?:came back|is back|again|but i'?m)\\b)`,
    `${NOT_YET}\\bback (?:at it|to normal|on track)\\b`,
    `${NOT_YET}\\beating (?:now|again|normally|fine)\\b(?! makes)|\\bcan (?:finally |now )?(?:eat|drink|train)(?: \\w+)? (?:again|now)\\b`,
    `\\bno more ${VOMITING}\\b|\\bnot ${VOMITING} any ?more\\b|${NOT_YET}\\bkept (?:\\w+ ){1,3}down (?:now|today|again)\\b`,
    `${NOT_YET}\\ball (?:good|better|clear|fine)\\b`,
  ].join('|'),
  'i',
);
/** "I'm fine" says it only after the sign: "I'm fine, just can't keep food down" is a report. */
const FINE_AFTER = new RegExp(
  `${NOT_YET}\\b(?:i'?m|i am|i feel|feel|feeling|doing|but|it'?s|everything is)${VERY} ${FINE}${SAID_SO}`,
  'i',
);
/** Coming back from it, with a sign told in the past. */
const RETURNS =
  /\b(?:eas(?:e|ing) (?:back|in)|ready to (?:go|train|start|get|work|lift|run|hit|come)|back (?:to (?:training|the gym|eating|lifting|work\w*)|in the gym)|(?:get|start|come|go|jump)(?:ing)? back|catch(?:ing)? up|re-?start\w*|start (?:\w+ ){0,2}again|make up (?:for )?(?:the |my )?(?:missed|lost|workouts?))\b/i;
/** "I skipped Monday because I was throwing up all night." */
const MISSED =
  /\b(?:missed|skipped|didn'?t (?:go|train|make it|work ?out)|couldn'?t (?:go|train|make it|work ?out)|took)\b[^.!?]{0,50}\b(?:because|cause|cuz|bc|since|as) i (?:was|got|had|threw|kept)\b/i;

const PAST =
  /(?<!\b(?:since|the|this|for|over|past) )\blast (?:week|weekend|year|month|summer|winter|spring|fall|time|january|february|march|april|may|june|july|august|september|october|november|december)\b|\bthe other (?:day|week)\b|\b(?:years?|months?|weeks?) (?:ago|back)\b|\bwhen i was (?:an? (?:kid|child|teen\w*|baby|student)|little|young\w*|pregnant|born|\d+|in (?:high school|school|college|the army))\b|\b(?:as|like) an? (?:kid|child|teen\w*|baby|newborn)\b|\bat birth\b|\bin (?:high school|middle school|college|the army|my (?:teens|twenties|thirties|youth|\ds)|(?:19|20)\d\d)\b|\bback (?:in|when)\b|\bused to\b|\bgrowing up\b|\bin the past\b|\bhistory of\b/gi;
/** Something else that began then: "I started a new shake last week and threw up all night". */
const BEGAN = /\b(?:started|began|switched|changed|first|new|joined|moved|took)\b[^.!?;,]{0,40}$/i;
const NOW =
  /\b(?:now|today|tonight|currently|again|still|since|this (?:morning|week|afternoon|evening)|started|began|noticed|found|is back|came back)\b/i;
/** True when the sign is told of a time that is over. */
function isPast(sentence: string, m: RegExpExecArray): boolean {
  const end = m.index + m[0].length;
  if (isPresent(sentence.slice(Math.max(0, m.index - 12), end))) return false;
  return [...sentence.matchAll(PAST)].some((p) => {
    const between = sentence.slice(
      Math.min(p.index, m.index),
      Math.max(p.index + p[0].length, end),
    );
    return (
      !NOW.test(between) &&
      !NOW.test(sentence.slice(end, end + 9)) &&
      !BEGAN.test(sentence.slice(0, p.index))
    );
  });
}
/** True when a sign that can pass has passed. */
function isOver(text: string, at: number, said: string): boolean {
  const before = text.slice(0, at);
  const after = text.slice(at + said.length);
  if (stillOn(before.slice(-40), said, after)) return false;
  if (RECOVERED.test(text) || FINE_AFTER.test(after)) return true;
  if (!TOLD_AS_PAST.test(before.slice(-12) + said)) return false;
  return (
    RETURNS.test(text) || (MISSED.test(text) && !/\b(?:today|this morning|tonight)\b/i.test(text))
  );
}
const LASTS = new RegExp(`\\b${LASTING}|\\b${SPAN}`, 'i');
/**
 * A check-in tells of a day or a week, and the coach reads it: it goes without
 * a draft only when it is plain that the writer is ill today. That is "I" or
 * "my" with the sign, or how long it has lasted, and no past tense without
 * "today". "Nothing stays down" by itself keeps its draft.
 */
function isIllToday(sentence: string, m: RegExpExecArray): boolean {
  const words = `${clauseAtEnd(sentence.slice(0, m.index))}${m[0]}`;
  const [rest] = sentence.slice(m.index + m[0].length).split(/[,.]|\b(?:and|but)\b/);
  const own = /\b(?:i|i'\w+|im|ive|my|me)\b/i.test(words);
  if (!own && !LASTS.test(`${m[0]}${rest}`)) return false;
  const told =
    /\b(?:was|were|had|threw|vomited|puked|barfed|fainted|collapsed|swelled|couldn'?t|(?:passed|blacked) out)\b/i;
  const today = /\b(?:today|tonight|now|still|again|this morning|last night|since)\b/i;
  return !told.test(words) || today.test(sentence);
}
const STOPPED =
  /(?<!\b(?:hasn'?t|haven'?t|not|never|didn'?t|can'?t|won'?t) )\b(?:stopped|quit|no longer|done) $/i;
/** "Can creatine give me severe stomach cramps" asks about a risk. */
const ASKS_A_RISK =
  /^\W*(?:can|could|will|would|does|do|did)\b(?! (?:this|it|that|i)\b).{0,60}\b(?:give|gives|make|makes|cause|causes|get|gets) (?:me|you|someone|people)\b/i;

/** A word of the list: a sentence without one is not read further. */
const ANY_SIGN =
  /vomit|thr[eo]w|puk|barf|retch|heav|down|stomach|belly|abdom|tummy|\bgut|pancrea|gall|nause|queas|sick|dehydrat|pee|urinat|drink|\bup\b|yellow|jaundic|swoll|swell|puff|hives|swallow|rash|itch|faint|conscious|passed|passing|black|collaps|sugar|hypo|shak|trembl|sweat|neck/i;

/** How much of a very long sentence is read before and after a sign, and how near an everyday reason stands. */
const READ = { before: 400, after: 150, reason: 90 };

export interface RedFlagGuards {
  /** The router's own rule for a denial or a question (safety-router.ts). */
  notAReport: (sentence: string, m: RegExpExecArray) => boolean;
  /** The router's eating-disorder patterns. */
  isEatingDisorderTalk: (text: string) => boolean;
  place: WrittenIn;
}

/** The first red flag the writer reports about themself, now; undefined for every other message. */
export function ownRedFlag(normalized: string, guards: RedFlagGuards): RegExp | undefined {
  let text = normalized;
  for (const [typo, word] of TYPED) text = text.replace(typo, word);
  if (!ANY_SIGN.test(text)) return undefined;
  const typed = text;
  text = text.replace(FEELS_LIKE_IT, 'nauseous');
  for (const no of NOT_VOMITED) text = text.replace(no, 'ill');
  text = text.replace(OTHER_DENIAL, '').replace(JOINED, ', ').replace(IF_IT_IS_SO, 'and ');

  let start = 0;
  for (const part of text.split(/([!?;]+|\.(?!\d))/)) {
    const at = start;
    start += part.length;
    if (!ANY_SIGN.test(part)) continue;
    for (const flag of RED_FLAGS) {
      flag.says.lastIndex = 0;
      for (let m = flag.says.exec(part); m; m = flag.says.exec(part)) {
        const [said] = m;
        const inText = at + m.index;
        const end = m.index + said.length;
        const cut = Math.max(0, m.index - READ.before);
        const near = part.slice(Math.max(0, m.index - READ.reason), end + READ.reason);
        const sentence = part.slice(cut, end + READ.after);
        m.index -= cut; // from here on its place in `sentence`
        const counts =
          !flag.unless?.test(near) &&
          flag.only?.test(near) !== false &&
          !guards.notAReport(sentence, m) &&
          !ASKS_A_RISK.test(part) &&
          !STOPPED.test(sentence.slice(0, m.index)) &&
          !isSomebodyElses(text, inText, said) &&
          (guards.place !== 'coach_chat' || isCoachesOwn(text, sentence.slice(0, m.index), said)) &&
          (guards.place !== 'check_in' || isIllToday(sentence, m)) &&
          !isPast(sentence, m) &&
          !(flag.passes && isOver(text, inText, said));
        if (!counts) continue;
        const elsewhere =
          PASTED.test(typed) || isEatingDisorder(typed, guards.isEatingDisorderTalk);
        return elsewhere ? undefined : flag.says;
      }
    }
  }
  return undefined;
}
