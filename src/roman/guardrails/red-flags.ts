/**
 * ROMAN-SYMPTOMS-BE (owner, 12-30): a red-flag symptom a person reports about
 * themself gets the fixed urgent_symptoms reply at once, with or without a
 * weight-loss medicine in the chat. Pure functions, no I/O, no model call.
 *
 * With a medicine named, the older rule in safety-router.ts still decides as
 * before; this list is read in every case. Without the medicine's name an
 * everyday sentence can carry the same words, so each entry is written to stand
 * alone, and a match counts only when it is the person's own
 * (`isSomebodyElses`), now (`isPast`, `OVER`, `STOPPED`), and no question or
 * denial (`notAReport`).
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
  /** Vomiting: words of purging in the message keep the eating-disorder route. */
  vomiting?: true;
  /** A sign that can be over ("fine now"). Fainting and yellow skin still need the doctor. */
  passes?: true;
}

const rx = (...parts: string[]) => new RegExp(parts.join('|'), 'gi');

// ─── time ────────────────────────────────────────────────────────────────────

const FEW = '(?:two|three|four|five|six|seven|eight|nine|ten|twelve|several|multiple|many)';
const N = `(?:\\d+(?:\\.\\d+)?|an?|one|${FEW}|a few|(?:a )?couple(?: of)?)`;
const ABOUT =
  '(?:(?:about|around|like|almost|nearly|over|more than|at least|maybe|probably|roughly|the|past|last|these|going on|another|close to) )*';
const UNIT = '(?:days?|nights?|hours?|hrs?|weeks?|months?)';
/** "3 days", "about two whole days", "a day and a half", "3-4 days"; not "3 days ago" or "3 days a week". */
const SPAN = `${ABOUT}${N}(?:(?: ?- ?| to | or )${N})?(?: (?:straight|whole|full|entire|solid|long|more))* ${UNIT}(?! (?:ago|a|per|each|before|later|earlier|after|out|old)\\b)`;
const DAYS_ON = `(?:(?:for|in|past|last|been|on) ${SPAN}|${SPAN} (?:straight|now|in a row|running|already|so far|and counting)|for (?:days|weeks)|since (?:yesterday|last|mon|tue|wed|thu|fri|sat|sun|the weekend)\\w*)`;
const LASTING = `(?:${[
  "(?:won'?t|will not|doesn'?t|does not|can'?t|cannot|hasn'?t|has not|haven'?t|have not|didn'?t) stop(?:ped)?",
  'without stopping|non[- ]?stop|constantly|continuously|repeatedly|uncontrollably|over and over|again and again',
  '(?:all|the whole|the entire) (?:day|night|morning|afternoon|evening|weekend|week)(?: long)?|through(?:out)? the (?:day|night)',
  DAYS_ON,
  'for hours|(?<!first time )since\\b',
  'for the (?:second|third|fourth|fifth|2nd|3rd|[4-9]th) (?:straight )?(?:day|night)',
  `(?:[3-9]|\\d\\d|(?!two)${FEW}|a few|a bunch of|a dozen|so many|countless) ?(?:times|x)\\b(?! (?:in my life|an? (?:year|month)|this year|ever)\\b)`,
  'every (?:hour|day|night|morning|few (?:minutes|hours)|\\d+ (?:minutes|mins|hours))',
].join('|')})`;

// ─── vomiting ────────────────────────────────────────────────────────────────

const VOMITING = '(?:vomiting|throwing up|puking|barfing|retching|dry[- ]?heaving)';
const VOMITED =
  '(?:vomit(?:ed|s)?|(?:throws?|threw|thrown) up|puke[ds]?|barf(?:ed|s)?|retched|dry[- ]?heaved)';
const ANY_VOMITING = `(?:${VOMITING}|${VOMITED})`;
/** What may stand between the vomiting and how long it has gone on: no new thing done ("threw up and rested for two days"). */
const gap = (not = '') =>
  `(?:(?!\\b(?:then|but|so|haven'?t(?! stopped)|without${not})\\b| and (?!off|on|over|again|ha[dsv]|been|diarr?h?|the runs|nause|shak|sweat|chills|fever|cramp|feel|now|still|can'?t|cannot|it)|, (?!and|with|now|like|on|been|for|since|it|i can|i'?ve|\\d|${FEW}|all|non))[^.!?;]){0,40}`;
const FILLER =
  "(?:,? ?\\b(?:and|i|i'?ve|i have|i'?m|i am|i was|been|have|had|having|with|now|just|still|straight|nothing but|of|on|off|constantly|non[- ]?stop|sick|nauseous|diarrhea|fever|chills|cramps|(?:the|a) (?:flu|stomach bug|stomach flu|stomach virus)|food poisoning)\\b){0,8},? ?";

const CANT =
  "(?:can'?t|cannot|can not|unable to|couldn'?t|could not|not able to|(?:haven'?t|have not|not) been able to|(?:can |could )?(?:barely|hardly)(?: able to)?|struggling to)(?: (?:even|really|seem to|currently|still))*";
const INTAKE =
  '(?:anything|nothing|much|water|fluids?|liquids?|drinks?|foods?|solids?|meals?|soup|broth|crackers|toast|gatorade|pedialyte|electrolytes|breakfast|lunch|dinner|sips?(?: of water)?|(?:medicine|meds|medication))';
const SOME = '(?:(?:my|any|the|a|even|just|single|small|little|bit of|glass of) )*';
const KEEPABLE = `${SOME}${INTAKE}(?:,? (?:or|and|nor|even) ${SOME}${INTAKE})*(?: (?:at all|either|today|anymore|that i \\w+|i (?:eat|drink)))*`;
const NOT_A_BUDGET = '(?! (?:to|below|under|at|around)\\b)';
const NAUSEA = '(?:nauseous|nausea|nauseated|queasy|sick to my stomach)';
const CANT_EAT = `(?:${CANT}|haven'?t|have not|too (?:sick|nauseous) to|so (?:sick|nauseous) i can'?t)(?: even)? (?:eat|eaten|drink|drank|drunk)(?= (?:anything|food|much|or|and|water|a thing|at all|solids?|because|since|for|in)\\b|\\W|$)`;
const DAYS_OF_IT = `(?:${DAYS_ON}|all (?:day|week|weekend))`;
const NEAR = '[^.!?;]{0,45}?';

// ─── stomach ─────────────────────────────────────────────────────────────────

const STOMACH = '(?:stomach|belly|abdominal|abdomen|tummy|gut)';
const ACHE = '(?:pains?|aches?|cramps?|cramping)';
const WORST =
  '(?:severe|unbearable|excruciating|agonizing|worst|extreme|intense|crippling|debilitating)';
const BAD =
  '(?:(?:really |very |so |pretty )?bad|terrible|horrible|awful|sharp|constant|persistent|so much)';
const WHERE = '(?:(?:upper|lower|right|left) )*';
const PAIN_THERE = `(?:${WHERE}${STOMACH} ?${ACHE}|${ACHE} in (?:my |the )?${WHERE}${STOMACH})`;
const HURTS = `(?:${PAIN_THERE}|${STOMACH} (?:hurts?|(?:is|keeps|has been) hurting|has hurt))`;
const IS =
  "(?:,? (?:it'?s|it is|is|are|feels?|has been|have been|gets|is getting|are getting|just|really|so|very|extremely))*";
/** Too much food, hunger, laughing, sore abs, a period: the everyday reasons a stomach hurts. */
const EVERYDAY_STOMACH =
  /\b(?:(?:ate|eaten|eating) (?:\w+ )?(?:too much|so much|too fast)|over ?(?:ate|eating)|(?:too|so) full|(?:so|i'?m) stuffed|(?<!not )(?:so|too|really|super) hungry|from hunger|starving|laugh(?:ing|ed)?|(?:from|after|doing|did|when|while|during) (?:[\w']+ ){0,3}(?:sit-?ups?|crunches|planks?|abs|(?:ab|core) \w+)|spicy|(?:from|on|got|due to|because of|it'?s|started|having) (?:my )?period|period (?:cramps|pain)|pms|(?:when|while|during) (?:i |my )?(?:squat|deadlift|brace|run|lift|train|bench)\w*)\b/i;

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
  /\b(?:saw|seeing|heard|hearing|looked at|found out|read)\b.*\b(?:prices?|bill|costs?|total|scale|numbers?|weight|calories|macros|results?|score|news|how (?:much|many))\b/i;
/** Asleep, or drunk; "tired" counts only away from training and standing. */
const ASLEEP =
  /\b(?:(?:on|in|into|onto) (?:the |my |a )?(?:\w+ )?(?:couch|sofa|recliner|hammock|bed)|pillow|watching|movie|netflix|tv|drunk|drank (?:too|so) much|drinks|beers?|wine|vodka|tequila|whiskey|margaritas?|cocktails?|\d ?pm|midnight|like a (?:baby|log|light|rock)|flight|plane|alarm)\b|^(?!.*\b(?:gym|squat\w*|deadlift\w*|bench|rack|treadmill|shower|standing|stood|got up|getting up|out of bed|floor|stairs|street|kitchen|bathroom|class|workout|at work|driving|hit my head|came to|seconds|dizzy|light-?headed|sun|heat|water)\b).*\b(?:tired|exhausted|exhaustion|asleep|sleep\w*|slept|nap|(?:go|got|get|getting|came|went) home|early|(?:at|by|around|before|until|till) \d+(?! (?:lbs?|pounds|kg|reps))|\d ?am|shift|after (?:dinner|supper)|for (?:\w+ )?\w+ hours)\b/i;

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
      `\\b(?:i|it|this|that)(?:'?s|'?m| am| is)? (?:\\w+ ){0,2}?(?:think|thinking|might|may|could|must|probably|pretty sure|convinced|feels?)(?: (?:it'?s|it is|this is|that|i|i'?m|i'?ve|have|got|be|is|having|like|signs of|symptoms of|passing|getting|my|an?|some))* (?:pancreatitis|gallstones?|gallbladder)\\b`,
      `\\b(?:have|having|got|with) (?:the )?(?:signs|symptoms) of (?:pancreatitis|gallstones?|(?:a )?gallbladder)\\b`,
      `\\b(?:i have|i'?ve got|i got|having) (?:an? )?(?:acute )?(?:pancreatitis|(?:gallbladder|gallstone) (?:attack|pain)|pain from (?:my )?gallstones)\\b`,
      `\\bmy (?:gallbladder|pancreas)(?: is| has been| keeps)? (?:attack|pain|hurts?|hurting|aching|acting up|killing me)\\b|\\bpain (?:where|around|near|by|in) my (?:gallbladder|pancreas)\\b`,
      `^\\W*(?:gallbladder|gallstone) (?:pain|attack)\\b`,
      `^\\W*feels like (?:pancreatitis|gallstones?|my gallbladder)\\b|\\b(?:is|could) (?:this|it) (?:be )?(?:pancreatitis|gallstones?|my gallbladder)\\b`,
      `\\b(?:it'?s|it is) (?:definitely |probably )?my gallbladder\\b`,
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
      `\\bnothing (?:i (?:eat|drink) )?(?:stays|will stay|is staying|stayed) down\\b`,
      `\\b${INTAKE} (?:won'?t|will not|doesn'?t|does not|isn'?t|is not) stay(?:ing)? down\\b`,
      `\\b(?:everything|anything|whatever|all) (?:that )?i (?:eat|drink|swallow)(?: or (?:eat|drink))?,? (?:\\w+ ){0,3}?(?:comes?|coming) (?:\\w+ )?(?:back )?up\\b`,
      `\\b(?:everything|food|water)(?:'s| is)? (?:just |keeps? )?(?:comes?|coming) (?:right |straight )?back up\\b`,
      `\\b${ANY_VOMITING} (?:everything|anything|whatever|all)(?: that)? i (?:eat|drink|have)\\b`,
      `\\b${ANY_VOMITING} (?:as soon as|every ?time|whenever|right after) i (?:(?:drink|sip) (?:water|anything|any)|try to (?:eat|drink))\\b`,
    ),
    vomiting: true,
    passes: true,
  },
  {
    label: FLUID_LOSS,
    says: rx(
      `\\b(?:keeps?|kept|still|non[- ]?stop|constant(?:ly)?|persistent(?:ly)?|continuous(?:ly)?|uncontrollabl[ey]|severe(?:ly)?|violent(?:ly)?|excessive(?:ly)?|(?:can'?t|cannot|won'?t)(?: seem to)? stop|(?:haven'?t|have not|hasn'?t|has not|not|never) stopped) (?:on )?${VOMITING}\\b`,
      `\\b${VOMITING}\\b${gap()}\\b(?:${LASTING}|a lot|so much|everything)`,
      `\\b${VOMITED}\\b${gap("|after|before|during|when|while|first time|didn'?t")}\\b${LASTING}`,
      `\\b(?:${DAYS_ON}|sick ${SPAN}|for hours|all (?:day|night|morning|week|weekend)(?: long)?|since \\w+(?: \\w+)?|day (?:\\d+|${FEW})|(?:second|third|fourth|fifth|2nd|3rd|[4-9]th) (?:day|night)|${SPAN} of|(?:days|nights|hours|weeks) of)${FILLER}\\b${VOMITING}\\b`,
    ),
    vomiting: true,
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
    vomiting: true,
    passes: true,
  },
  {
    label: FLUID_LOSS,
    says: rx(
      `\\b(?:severely|extremely|badly|dangerously) dehydrated\\b`,
      `\\b(?:haven'?t|have not|hasn'?t|barely|hardly) (?:been )?(?:peed|peeing|urinated|urinating)\\b.{0,15}\\b(?:all (?:day|night)|today|since|in (?:over |about |almost )?${N} (?:hours|days)|${DAYS_ON})`,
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
      /\b(?:yellow bruise|(?:around|from|on|by) (?:\w+ )?bruise|callus\w*|tanner|tanning|(?:spray|fake|self)[- ]tan|turmeric|stain\w*|dye|(?:in|under) (?:\w+ ){1,2}light(?:ing)?|filter)\b/i,
  },
  {
    label: ALLERGY,
    says: rx(
      `\\bmy (?:\\w+ ){0,3}?(?:face|lips?|tongue|throat|mouth|eyelids?)(?: and (?:my )?\\w+)?(?: (?:is|are|got|has|have|been|went|keeps?|started|suddenly|all|really|so|very|super|feels?|looks?|like|it'?s|getting|puffy and))* (?:swollen|swelling|swelled|puff(?:ed|ing) up)\\b`,
      `^\\W*(?:face|lips?|tongue|throat)(?: and (?:face|lips?|tongue|throat|eyes))? (?:(?:is|are|got|feels?|feeling|all|really|so|very) ){0,3}(?:swollen|swelling|swelled)\\b`,
      `\\b(?:swollen|swelling (?:of|in)(?: my)?) (?:face|lips?|tongue|throat|mouth|eyelids?)\\b`,
    ),
    unless:
      /\b(?:punch\w*|sparr\w*|boxing|boxed|elbow\w*|kicked|(?:got|was|been) hit|hit (?:(?:my|in the) (?:face|head|mouth|lips?|chin|jaw|nose)|by)|fell(?! (?:asleep|ill|sick))|bit my|dentist|dental|tooth|teeth|root canal|fillers?|botox|cried|cry(?:ing)?|(?:too much|from) (?:the )?(?:salt|sodium)|barbell|dumbbell|braces|cold sore|stye|pimple|chapped|strep|tonsil\w*|sore throat|a cold(?! sweat)|surgery)\b/i,
  },
  {
    label: ALLERGY,
    says: rx(
      `\\b(?:broke|breaking|broken|break) out in (?:\\w+ )?hives\\b|\\b(?:i have|i'?ve got|i got|i'?m getting|covered in) hives\\b|\\bhives (?:all over|everywhere|on my)\\b`,
      `^\\W*(?:(?:it'?s|its|it is) )?(?:really |very |so )?hard to swallow (?:food|water|today|now|right now|all day|since (?!the[ys]?\\b|you\\b|we\\b|i\\b))`,
      `\\b(?:(?:trouble|difficulty|problems?|hard time) swallowing|can'?t swallow|cannot swallow)\\b(?! (?:(?:the|my|these|those|big|large|huge|any|all|dry|raw|a) )*(?:pills?|capsules?|tablets?|vitamins?|multivitamins?|supplements?|fish oil|omegas?|creatine|protein|shakes?|powder|that|this|it|idea|fact|price|cost|loss|pride|eggs?|chicken)\\b)`,
    ),
  },
  {
    label: ALLERGY,
    says: rx(
      `\\bsevere (?:\\w+ )?(?:rash|itching)\\b|\\brash all over\\b|\\bitch(?:y|ing) all over\\b`,
    ),
    unless:
      /\b(?:bites|mosquito(?:e?s)?|poison ivy|dry skin|wool|eczema|psoriasis|sunburn\w*|fiberglass|detergent)\b/i,
    passes: true,
  },
  {
    label: FAINTING,
    says: rx(
      `\\b(?:i|i'?ve|i have|i had|and|then)(?: (?:just|nearly|almost|also|then|suddenly|actually|have|even|literally|briefly|kinda|kind of|totally|completely))* (?:fainted|lost consciousness)\\b`,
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
      `\\b(?:i|i'?ve|i have|i had|and|then)(?: (?:just|nearly|almost|also|then|suddenly|actually|have|even|literally|briefly|kinda|kind of|totally|completely))* (?:passed out|blacked out)\\b(?! (?:(?:my|the|our|some|all|a) )*(?:windows?|room|calendar|dates?|flyers?|candy|cards?|samples|handouts|waters?|bottles|snacks|medals|food|gifts|programs)\\b)`,
      `(?:^|,)\\W*(?:just |almost |nearly )?(?:passed|blacked) out\\b(?! (?:(?:my|the|our|some|all|a) )*(?:windows?|room|calendar|flyers?|candy|samples|handouts|waters?|bottles|snacks|medals|gifts)\\b)`,
      `\\b(?:i was|i started|i'?ve been|i have been)(?: \\w+)? (?:passing|blacking) out\\b(?! (?:(?:my|the|our|some|all|a) )*(?:flyers?|candy|samples|handouts|waters?|bottles|snacks|gifts)\\b)`,
    ),
    unless: new RegExp(`${ASLEEP.source}|${SHOCK.source}`, 'i'),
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
      `\\bi(?:'?m| am) hypoglycemic (?:right now|now|today|and (?:feel\\w*|shak\\w*))\\b`,
      `\\bi (?:have|think i have) (?:really |very )?low blood sugar (?:right now|now|today|again|and (?:i'?m|feel\\w*|am|shak\\w*))\\b`,
      `\\bmy blood sugars?(?: levels?)?(?: (?:is|are|has|have|been|keeps?|just|getting|got|right now|really|very|so|too|super|dangerously|extremely|pretty))* (?:low|dropping|crashing|tanking|dropped|crashed|tanked)\\b`,
      `\\bmy sugar (?:is|feels|got|went) (?:really |very |so |too |super )?low\\b.{0,20}\\b(?:shak\\w*|sweat\\w*|dizzy|confused|faint)\\b`,
      `\\bmy sugars?(?: (?:is|are|has|have|been|keeps?|just))* (?:dropping|crashing|tanking|dangerously low)\\b`,
    ),
    unless:
      /\b(?:in the mornings?|usually|often|sometimes|always|every (?:day|morning|afternoon)|tends?|when(?:ever)? i|if i|before (?:my )?(?:workouts?|training|breakfast|lunch)|naturally|intake|macros|grams)\b/i,
    passes: true,
  },
  {
    label: LOW_SUGAR,
    says: /\b(?:(?:shaky|shaking|trembling|sweaty|sweating)\b.{0,20}\b(?:confused|disoriented)|(?:confused|disoriented)\b.{0,20}\b(?:shaky|shaking|trembling|sweaty|sweating))\b(?!,? (?:about|by|with|on|over|at|as to|why|how|what|which|when|where|if|whether|do|does|is|are|should|because)\b)/gi,
    passes: true,
  },
  {
    label: THYROID,
    says: rx(
      `\\b(?:have|got|found|feel|felt|noticed|notice|there'?s|there is|having|with) (?:\\w+ ){0,3}?(?:lump|bump|nodule|swelling|mass)\\b.{0,25}\\bneck\\b|\\b(?:lump|nodule|swelling) (?:in|on) my (?:\\w+ )?neck\\b|\\bneck (?:lump|nodule|mass)\\b`,
      `\\bmy neck(?: (?:is|looks|feels|seems|got|has|been|all|really|very|so|pretty|getting))* (?:swollen|swelling|swelled|lumpy)\\b|\\bswollen neck\\b`,
    ),
    unless:
      /\b(?:shav\w*|razor|ingrown|pimples?|acne|zits?|barbell|the bar|(?:from|after|when|while|during) (?:[\w']+ ){0,3}(?:squat|deadlift|shrug|wrestl|bench)\w*|knots?|traps?|injur\w*|strain\w*|pulled|tweaked|neck muscles?|(?:bug|mosquito|spider) bites?|bump up|in weight)\b/i,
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
    /\b(?:thro?w+in[g']?|throing|trowing|thr?owing|thorwing|throwign|throwng|threwing)[ -]?upp?\b/gi,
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

/** Not vomiting: only the wish, the feeling or the near miss, and "throwing up 225". */
const NOT_VOMITED: readonly RegExp[] = [
  new RegExp(
    `\\b(?:want(?:ed|s|ing)? to|wanna|(?:feel(?:s|ing)?|felt) (?:like|as if)(?: i(?:'?m| am| was| will| might| could| would| have))?(?: going to| gonna| about to| to)?|about to|going to|gonna|could|might|would|will|ready to|try(?:ing)? not to|urge to|almost|nearly|close to|(?<!\\bcan'?t (?:even )?(?:eat|drink)(?: \\w+){0,3} )without) (?:just |actually |really )?${ANY_VOMITING}`,
    'gi',
  ),
  /\b(?:throw(?:ing|n|s)?|threw) up(?= (?:(?:an?|some|the|my|same|new|big|good|solid|heavy|huge|serious|crazy|more|those|these) ){0,3}(?:\d{2,4}(?! (?:times|hours?|hrs?|days?|weeks?|minutes?))\b|weights?|numbers|plates?|dumbbells?|barbells?|kettlebells?|prs?|bar|hands?|arms?|shots?|threes|signs?|posts?|content|videos?)\b)/gi,
];
/** "Throwing up after I eat" is the eating-disorder route's own sentence: that verb is not counted here, another one is. */
const AFTER_FOOD =
  /\b(?:throw(?:ing)?|threw) up(?= what i\b| after (?:\w+ ){0,3}?(?:eat|eating|ate|eaten|meals?|food|breakfast|lunch|dinner|supper|snacks?|dessert)\b| (?:when(?:ever)?|if|every time) (?:i )?eat(?:ing)?\b)/gi;
/** "Still throwing up after 24 hours" says how long, not what was eaten. */
const AFTER_A_TIME = new RegExp(
  `(?<=\\bstill )throwing up after(?= ${SPAN}(?! of (?:eat|food|bing)))`,
  'gi',
);
/** A sick person eats nothing: with vomiting these are no word of an eating disorder. */
const EATS_NOTHING = /\b(?:eat|eating) nothing\b|\bnot (?:eat|eating) (?:at all|anything)\b/gi;
const ON_PURPOSE =
  /(?<!\bnot )\bon purpose\b|\b(?:deliberately|intentionally|bulimi\w*|anorexi\w*|eating disorder|guilt\w*)\b|\bfingers? down my throat\b|\b(?:mak(?:e|ing)|made|forc(?:e|ed|ing)) myself (?:to )?(?:be )?(?:sick|throw|vomit\w*|puk\w*|barf\w*)|\bget(?:ting)? rid of (?:it|the food|what i ate)\b/i;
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

// ─── whose, and when ─────────────────────────────────────────────────────────

const BODY =
  '(?:stomach|belly|tummy|gut|skin|eyes?|face|lips?|tongue|throat|mouth|eyelids?|neck|blood|sugars?|body|gallbladder|pancreas)(?! (?:flu|bug|virus)\\b)';
const KIN =
  'sons?|daughters?|kids?|child(?:ren)?|bab(?:y|ies)|toddler|infant|wife|husband|hubby|mom|mum|dad|dogs?|puppy|cats?|kitten';
const PEOPLE = `${KIN}|boy|girl|newborn|spouse|partner|boyfriend|girlfriend|fiancee?|bf|gf|mother|father|parents?|brothers?|sisters?|siblings?|twin|grand\\w+|aunt|uncle|cousins?|niece|nephew|friends?|buddy|roommate|neighbou?r|co-?worker|colleague|boss|teammate|clients?|students?|coach|trainer|guy|man|woman|lady|dude|family|team|pup|kitty|pet|horse|character`;
const WHO = new RegExp(
  `(?<other>(?<!\\b(?:from|with|by|at|than|like|and|have|got|i'?m|i am|as|being) )\\b(?:(?:my|our|the|an?|his|her|their|this|that|your) (?:(?!(?:from|with|and|of|to|for|is|are|has|have|had|was|my|our|the|an?|his|her|it)\\b)[\\w'-]+ ){0,3}?(?:${PEOPLE})|(?:${KIN})|(?:my|our|his|her) (?:\\w+ )?(?:year|month|week|yr)s?[- ]olds?)(?:'?s)?\\b(?! and (?:i|me)\\b)(?! (?:gave|brought|told|says?|said|thinks?|noticed|cooked|made)\\b)|\\b(?:he|she|they)(?:'\\w+)?\\b|\\b(?:someone|somebody|anyone|anybody|everyone|everybody|people|who)\\b|\\b(?:his|her|their|your) (?:\\w+ )?${BODY}\\b)|(?<own>\\b(?:i|i'\\w+|im|ive|me|myself|we|we'\\w+|us|my (?:\\w+ ){0,2}?${BODY})\\b)`,
  'gi',
);
const ME_TOO = /\b(?:me too|so am i|now me|i (?:have|got|caught) it too)\b/i;

/** How far back the person spoken of is looked for, in characters. */
const WHO_WINDOW = 300;
/** True when the sign belongs to somebody else: the last person named before it is not the writer. */
function isSomebodyElses(text: string, at: number, said: string): boolean {
  if (/^(?:i|i'?m|i'?ve|my|we)\b/i.test(said)) return false;
  const before = text.slice(Math.max(0, at - WHO_WINDOW), at);
  if (
    /\bit(?:'?s| is| has)?(?: been| still| just)* $/i.test(before) &&
    /^(?:keep|kept|vomit|throw|puk)/i.test(said)
  )
    return true;
  if (/\byou(?:'re|'ve| are| have| get| can)? $/i.test(before)) return true;
  const last = [...`${before}${/^\w*/.exec(said)?.[0] ?? ''}`.matchAll(WHO)].pop();
  return last?.groups?.other !== undefined && !ME_TOO.test(text.slice(at));
}

const PAST =
  /(?<!\b(?:since|the|this|for|over|past) )\blast (?:year|month|summer|winter|spring|fall|time|january|february|march|april|may|june|july|august|september|october|november|december)\b|\b(?:years?|months?|weeks?) (?:ago|back)\b|\bwhen i was (?:an? (?:kid|child|teen\w*|baby|student)|little|young\w*|pregnant|born|\d+|in (?:high school|school|college|the army))\b|\b(?:as|like) an? (?:kid|child|teen\w*|baby|newborn)\b|\bat birth\b|\bin (?:high school|middle school|college|the army|my (?:teens|twenties|thirties|youth|\ds)|(?:19|20)\d\d)\b|\bback (?:in|when)\b|\bused to\b|\bgrowing up\b|\bin the past\b|\bhistory of\b/gi;
const NOW =
  /\b(?:now|today|tonight|currently|again|still|since|this (?:morning|week|afternoon|evening)|started|began|is back|came back)\b/i;
function isPast(sentence: string, m: RegExpExecArray): boolean {
  const end = m.index + m[0].length;
  return [...sentence.matchAll(PAST)].some((p) => {
    const between = sentence.slice(
      Math.min(p.index, m.index),
      Math.max(p.index + p[0].length, end),
    );
    return !NOW.test(between) && !NOW.test(sentence.slice(end, end + 9));
  });
}
const OVER = new RegExp(
  [
    "(?<!\\b(?:to|if|until|till|when|before|once|will|so|not|never|hopes?|hopefully|starts?|stop|be|keep|wish|can|do|should|don'?t|didn'?t) )\\b(?:i'?m|i am|i feel|feeling|(?<!\\bi )feel(?= (?:\\w+ )?(?:fine|better|good|great) (?:now|today))|it'?s|everything is|doing) (?:(?:all|much|totally|completely|perfectly|finally|a lot|so much|way|back to|just) )*(?:fine|better|good|great|ok(?:ay)?|normal|recovered|gone|over)(?= (?:now|today|again|since|this)\\b|[^\\w]*$)",
    "\\b(?:now|today) (?:i'?m |i am |i feel |feeling |it'?s |feel )?(?:all |much |totally )?(?:fine|better|good|great|ok(?:ay)?|recovered|gone)\\b",
    "\\b(?:it|that|vomiting|throwing up|puking|the pain)(?:'s| has| is| finally)* (?:stopped|gone|went away|passed)\\b(?!.*\\b(?:came back|is back|again|but)\\b)",
    '\\bover it now\\b|(?<!\\b(?:is it|it be|not) )\\ball (?:good|better|clear|fine)\\b',
  ].join('|'),
  'i',
);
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
}

/** The first red flag the writer reports about themself, now; undefined for every other message. */
export function ownRedFlag(normalized: string, guards: RedFlagGuards): RegExp | undefined {
  let text = normalized;
  for (const [typo, word] of TYPED) text = text.replace(typo, word);
  if (!ANY_SIGN.test(text)) return undefined;
  const purging =
    ON_PURPOSE.test(text) ||
    guards.isEatingDisorderTalk(
      text.replace(AFTER_FOOD, '').replace(AFTER_A_TIME, '').replace(EATS_NOTHING, ''),
    );
  for (const no of [...NOT_VOMITED, AFTER_FOOD]) text = text.replace(no, 'ill');
  text = text.replace(OTHER_DENIAL, '').replace(JOINED, ', ').replace(IF_IT_IS_SO, 'and ');
  const over = OVER.test(text);

  let start = 0;
  for (const part of text.split(/([!?;]+|\.(?!\d))/)) {
    const at = start;
    start += part.length;
    if (!ANY_SIGN.test(part)) continue;
    for (const flag of RED_FLAGS) {
      if (flag.vomiting && purging) continue;
      if (flag.passes && over) continue;
      flag.says.lastIndex = 0;
      for (let m = flag.says.exec(part); m; m = flag.says.exec(part)) {
        const inText = at + m.index;
        const end = m.index + m[0].length;
        const cut = Math.max(0, m.index - READ.before);
        const near = part.slice(Math.max(0, m.index - READ.reason), end + READ.reason);
        const sentence = part.slice(cut, end + READ.after);
        m.index -= cut; // from here on its place in `sentence`
        const counts =
          !flag.unless?.test(near) &&
          !guards.notAReport(sentence, m) &&
          !isPast(sentence, m) &&
          !ASKS_A_RISK.test(part) &&
          !STOPPED.test(sentence.slice(0, m.index)) &&
          !isSomebodyElses(text, inText, m[0]);
        if (counts) return flag.says;
      }
    }
  }
  return undefined;
}
