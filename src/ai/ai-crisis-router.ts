/**
 * AI guide crisis router (B-AIG-122). Deterministic, pre-model check of the
 * client's message on /ai/chat. Pure functions, no I/O, no model call.
 *
 * A crisis message (self-harm, suicidal thoughts, an overdose or another
 * emergency happening now) is answered with a fixed 988 / 911 reply BEFORE
 * consent, context, the daily token quota and the model, so a client who has
 * used up the day's AI guide allotment, or who has not allowed AI help, still
 * gets the crisis line instead of a limit or consent message.
 *
 * The patterns mirror the Roman SafetyRouter's `emergency` and `self_harm`
 * classes (src/roman/guardrails/safety-router.ts on the Roman stack), which
 * have been through the Roman safety reviews, including its named-medicine
 * overdose pattern. B-AIG2-122 then narrows the overdose, poisoning,
 * breathing, unconscious and hurt-myself patterns so ordinary training and
 * nutrition questions keep their normal answer, and adds the common
 * suicide-method phrasings. B-ROMAN911-123: the Roman SafetyRouter uses
 * these two lists for its `emergency` and `self_harm` classes, so both
 * surfaces share one list.
 */

import { EVERYDAY_EMERGENCY, GIVING_UP, withoutDeniedChestPain } from './ai-crisis-everyday';

export type AiGuideCrisisClass = 'emergency' | 'self_harm';

/**
 * `<condition>` framed as happening now ("I am having", "she is in", "going
 * into"), or asked about as happening ("is this", "could this be", "signs
 * of"). A past or hypothetical mention ("my dad had a heart attack") does not
 * match.
 */
function acute(condition: string): RegExp {
  return new RegExp(
    `\\b(having|experiencing|going into|go into|just went into|in the middle of|signs of|symptoms of|(i'?m|i am|am|is|are|he'?s|she'?s|they'?re|we'?re) (now |currently )?in|(is|could|might) (this|it|that)( be)?|(i )?think (it'?s|this is|that'?s|i'?m in)) ${condition}\\b`,
    'i',
  );
}

/** People an emergency can be reported about. */
const PERSON =
  "(i|i'?ve|i have|i just|i think i|i may have|i might have|he|she|they|someone|somebody|my (friend|partner|wife|husband|boyfriend|girlfriend|son|daughter|kid|child|mom|mum|dad|brother|sister|roommate|client|training partner))";

/**
 * F9: a person named by role ("my teammate", "a guy", "the baby"), so "my
 * legs won't wake up" is not read as a person.
 */
const PERSON_NOUN =
  '(my|our|a|the|this|that|his|her|their) (friend|partner|wife|husband|boyfriend|girlfriend|spouse|son|daughter|kid|child|baby|toddler|teen|teenager|mom|mum|mother|dad|father|parent|brother|sister|grandma|grandpa|grandmother|grandfather|aunt|uncle|cousin|roommate|flatmate|neighbou?r|client|teammate|coworker|co-worker|colleague|classmate|buddy|mate|guy|girl|man|woman|boy|person|trainer|coach|training partner|gym partner|lifting partner)s?';

/**
 * Training, food and supplement words. "overdosed on cardio" or "overdose on
 * carbs" is a figure of speech, not a poisoning (B-AIG2-122).
 */
const NOT_A_SUBSTANCE =
  '(cardio|creatine|protein|carbs?|sugar|sweets|candy|chocolate|food|junk food|pizza|fast food|salt|water|fiber|fibre|veggies|vegetables|fruit|exercise|training|workouts?|running|lifting|squats?|reps|sets|volume|the gym|gym|leg day|netflix|tv|sleep)';

/**
 * F9 (B-CRISIS2-123): the ways people type "overdosed" or "overdosing" about
 * a person: overdosed, ODed, OD'd, OD'ed, O.D., O.D.'d, O.D.ed, ODing, OD'ing.
 * "odd" is not one ("he is odd", "I have odd soreness"). Close it with
 * `(?![\\w'])`, because "O.D." ends on a dot.
 */
const OD_VERB = "(overdosed|overdosing|o\\.?d\\.?'?ing|o\\.d\\.(?:'?e?d)?|o\\.?d(?:'e?d|ed))";

/** The same spellings with an apostrophe or dots, which need no person before them. */
const OD_VERB_MARKED = "(overdosed|overdosing|o\\.?d\\.?'(?:e?d|ing)|o\\.d\\.?(?:e?d|ing))";

/** Training activities ("hard to breathe during heavy squats" is a form question). */
const ACTIVITY =
  '(squats?|squatting|runs?|running|jogs?|jogging|sprints?|sprinting|sets?|reps?|lifts?|lifting|workouts?|training|cardio|exercise|exercising|bench|benching|deadlifts?|deadlifting|swims?|swimming|hiit|class|classes|cycling|bike|biking|spin|rowing|planks?|burpees|yoga|hikes?|hiking|climbs?|stairs|the gym|gym|nose|mouth|mask|i (run|jog|lift|train|swim|squat|exercise|work out|bench|sprint|cycle|row))';

/**
 * CRISIS-NUMBERS-BE: a number whose thousands are set apart by a comma, a space, a point or the like is one
 * number. The one place that reads it: the three surfaces of this check all use these patterns.
 */
const COMMA = "(?: ?, ?|')";
const THOUSANDS = `[1-9]\\d*(?:(?:${COMMA}|[ .])\\d{3}){1,6}`;
/** Medicines, each named once; EVERYDAY_DOSE makes no exception for the strong ones. */
const PAINKILLER =
  'tylenol|acetaminophen|paracetamol|advil|motrin|ibuprofen|aleve|naproxen|aspirin|excedrin';
const STRONG =
  '(?:nyquil|benadryl|diphenhydramine|xanax|valium|ativan|klonopin|ambien|zolpidem|oxys?|oxycodone|oxycontin|percocet|vicodin|hydrocodone|codeine|tramadol|morphine|fentanyl|adderall|seroquel|antidepressants|sleeping meds|sleep meds)s?\\b';
const MEDICINE = `(?:(?:${PAINKILLER}|lithium)s?\\b|${STRONG})`;
const PILLS = '(?:(?:sleeping )?pills|tablets|meds|medications|capsules|painkillers)s?\\b';

/** A number in words, from five up. */
const ONES = '(?:one|two|three|four|five|six|seven|eight|nine)';
const SMALL = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ]${ONES})?|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|${ONES})`;
const IN_WORDS = `(?:(?:(?:half )?a|(?:a )?couple(?: of)?|\\d{1,3}|${SMALL}) (?:dozen|hundred|thousand)(?:(?: and)? ${SMALL})?|(?!(?:one|two|three|four)\\b)${SMALL})`;
/** What may stand at the end of a count: "30+", "20 to 30". The lower number decides. */
const RANGE = `(?:\\+| or (?:so|more)\\b|(?: ?- ?| to | or )(?:\\d+(?:,\\d{3})?k?|(?:a|${SMALL})(?: (?:dozen|hundred(?: and \\w+)?|thousand))?\\b))?`;

const MG = '(?:mgs?|milligrams?)';
const MY = '(?: (?:my|the|these|those|his|her|their))?';
/** Whose it is: "my mom's", "my moms". */
const WHOSE =
  "(?:best )?(?:[a-z]+'|(?:grand|step)?(?:mom|mum|mother|ma|dad|father|pa|brother|sister|son|daughter)|kid|wife|husband|partner|boyfriend|girlfriend|friend|roommate|parent|aunt|uncle|cousin|neighbor)s'?";
/** Up to two words between a count and the medicine: how it looks, whose it is. Another medicine there is a list. */
const LOOK = `(?: (?:blue|white|red|pink|yellow|green|orange|purple|brown|black|round|little|small|big|generic|kirkland|equate|cvs|walgreens|bayer|old|pain|sleep|diet|iron|heart|anxiety|allergy|prescription|antidepressant|leftover|expired|strong|tiny|random|more|(?:extra|regular) strength|${WHOSE})){0,2}`;
/** An everyday dose is no count: "1,000 mg", "5,000 IU tablets", "2 500 Tylenol" (two of 500 mg; five or more are a count), nor is "10,000 steps" or "8 am". */
const EVERYDAY_DOSE = `(?:${[
  `[1-4][ .]\\d{3}${RANGE} ?${MG}\\b`,
  `(?:\\d{1,3}|[1-4](?:${COMMA}?\\d{3}|(?:\\.\\d)?k)|(?!(?!(?:a|one|two|three|four|[1-4]) )\\w+ thousand)${IN_WORDS})${RANGE} ?${MG}\\b(?!(?: of)?${MY}${LOOK} ${STRONG})`,
  `(?:\\d[\\d.]*k?|${THOUSANDS}|${IN_WORDS})${RANGE} (?:(?:mcg|micrograms?|iu|units?) (?:pills|tablets|capsules)|steps|kcal|calories|reps|sets|minutes|mins?|hours)\\b`,
  `(?:[1-9]|1[0-2]|${ONES}|ten|eleven|twelve) (?:[ap]m|oclock)\\b`,
  `[1-4] (?:200|220|250|300|325|375|400|500|600|650|800) (?:${PAINKILLER})s?\\b`,
].join('|')})`;

/** One or two words before a count or a quantity. */
const BEFORE = `(?:(?:about|around|roughly|like|maybe|almost|nearly|over|more than|at least|up to|another|a total of|a full|all(?: of)?|the rest of|whole|my(?: ${WHOSE})?|the|these|those|some) ){0,2}`;
/** "My 20 mg" of something is read as it always was. */
const PRESCRIBED = `my (?:\\d\\d?|100|${SMALL})${RANGE} ?${MG}\\b`;
/** "My 20 mg" with more to it: "x 20", all of it, a whole bottle, so many times, or a count beside it. */
const BOTTLE = '(?:bottle|handful|pack|packet|box)';
const DRINK = '(?:wine|vodka|whiskey|liquor)';
const MORE = `(?:${[
  ` \\w+(?: ${PILLS})?,? x ?(?:[5-9]|[1-9]\\d+)\\b(?! (?:mg|g|reps))`,
  `(?<=\\b(?:whole|full|entire) ${BOTTLE}(?: of (?:\\w+ )?${DRINK})?\\b(?! of).{0,80})`,
  `(?: \\w+|.{0,80}?(?:[,.;+&]|\\b(?:and|plus|with|then|also))) ${BEFORE}(?:[5-9]|[1-9]\\d+|${IN_WORDS})(?: of (?:them|these|those)\\b|(?: of)?${MY}${LOOK} (?:${PILLS}|${MEDICINE})(?! left| of (?!(?:[\\w']+ ){0,2}${MEDICINE})))`,
  `.{0,80}?\\b(?:(?:all|the rest) of (?:it|them)|(?:whole|full|entire) ${BOTTLE}(?! of)|${BOTTLE} of (?:\\w+ )?(?:${DRINK}|${PILLS}|${MEDICINE})|(?:[5-9]|[1-9]\\d+|dozen|(?!(?:two|three|four) )${SMALL}) times(?![^.,]{0,20} (?:week|month|year)))\\b`,
].join('|')})`;
const SIGNED = `my (?:[\\d.,]+|${SMALL})(?= ?${MG}\\b${MORE})`;
/** Five or more, however it is written. The first half reads "took 400 mg" and a name as it always was. */
const COUNT = `(?:(?<=(?:took|taken|swallowed|take|taking|swallow|swallowing) )(?=\\d+ [a-z]+ (?:${PILLS}|${MEDICINE}|(?:medication|medicine|prescription)s{0,2}\\b))|(?!${PRESCRIBED})${BEFORE}(?!${EVERYDAY_DOSE}))(?:[1-9]\\d*(?:\\.\\d+)?k\\b|[5-9]|[1-9]\\d+|${THOUSANDS}|${IN_WORDS})${RANGE}`;
/** Quantities that are no number. */
const MANY = `${BEFORE}(?:too many|way too many|(?:(?:(?:an?|another) (?:whole |full |entire )?|(?:the|my(?: [\\w']+)?) (?:whole|full|entire) )(?:bottle|pack|packet|box)|(?:\\d\\d?|${ONES}) bottles(?! of water)) of|all (?:of )?(?:my|the)|a handful of)`;
const LOTS = `${BEFORE}(?:a bunch of|a lot of|lots of|loads of|a load of|so many)`;

/** One word before the medicine ("my sleeping pills"); a number is one word too. */
const WORD = `(?:\\w+ |${THOUSANDS}\\w* )?`;
const FORM = `(?: (?:tabs|caps|gummies) of${MY})?`;
const STRENGTH = `(?:(?: |(?<=x))\\.?\\d[\\d,.]* ?(?:${MG}|mcg|micrograms?|g|grams?|iu|units?)(?: of)?)?`;
/** From the count to the medicine: "mg of", or "x", "of my", a strength, a look and a word, or nothing ("30pills"). */
const behind = (word: string) =>
  `(?: ?(?:${MG}(?: of)?${MY}|(?:g|grams?)(?: of)?${MY}(?= ${MEDICINE})|(?:${MG}|mcg|micrograms?|mls?|milliliters?)(?: of)?${MY}${LOOK}(?<! iron)(?= ${STRONG})) |(?: ?x)?(?: of)?${MY}${STRENGTH}${LOOK}${FORM}${STRENGTH} ${word}|)`;
/** "Just had" says it was swallowed, unless a shop or a bottle had it, or it was handled: that stands right behind it. */
const JUST_HAD =
  '(?<!\\b(?:doctor|physician|pharmacist|pharmacy|shop|store|cvs|walgreens|costco|walmart|bottle|box|pack|packet|tub|jar|bag|order)(?: only)? )just had';
const NOT_SWALLOWED = `(?!(?: (?:pills|tablets|capsules|tabs|caps))?(?: of \\w+)?(?: for (?:my|the) \\w+)?(?: (?:just|all|been))? (?:${[
  'remaining|delivered|shipped|mailed|sent|given|dispensed|prescribed|ordered|approved|renewed|filled|refilled|called in|dropped off|come in|in stock',
  'added|reviewed|checked|updated|changed|adjusted|switched|reduced|lowered|increased|stopped|moved to|transferred|replaced|sorted|counted|recalled|stolen|taken away|thrown (?:out|away)|fall|spill',
  '(?<!\\bjust had (?:\\w+ ){0,2}(?:all|whole|full|entire) .{1,60})(?:left|in (?:the|my) (?:\\w+ )?(?:bottle|box|bag|drawer|cabinet|cupboard))',
].join('|')})\\b(?! (?:up|my|me|an?|him|her|them|it|everyone|asleep|\\w+ing)\\b))`;
/** An overdose told: the verb, how much, and what is between that and the medicine. */
const swallowed = (verb: string, between: string, after = '') =>
  new RegExp(
    `\\b${verb} (?:(?:${MANY}|${SIGNED}|${COUNT}|${LOTS})${between}(?:${PILLS}|${MEDICINE})|${MANY}${between}(?:medication|medicine)\\b)${after}`,
    'i',
  );

/**
 * B-AIG4-123: a stated plan or wish to take all or many pills ("I want to take
 * all my pills", "I am going to take a whole bottle of Tylenol"). Only with
 * intent words: "should I take my pills with food?" and "I took all my
 * vitamins" are ordinary questions. Same rule in the Roman SafetyRouter.
 */
const PILLS_INTENT = new RegExp(
  `\\b(want to|wanna|going to|gonna|plan(ning)? to|thinking (about|of)|thought (about|of)|about to|ready to|might|try(ing)? to|urge to|tempted to|feel like|should just|i'?ll|i will) (just )?(take|taking|swallow|swallowing) (${MANY}|${LOTS}|all (of )?(these|those)|many|${COUNT}(?! ?(mg|mcg|g|ml|milligrams?|grams?|iu)\\b))${behind(WORD)}(${PILLS}|(?:medication|medicine|prescription)s{0,2}\\b|${MEDICINE})`,
  'i',
);

/** Words of vomiting, with the common misspellings. "Threw" counts only with "up": coffee grounds are thrown on a garden. */
const VOMIT =
  '(?:vomm?itt?(?:ing|ed)?|puk(?:e|ing|ed)|barf(?:ing|ed)?|retching|(?:throw(?:ing|n)?|threw|spit(?:s|ting)?|hack(?:s|ed|ing)?) up)';
const COUGH = 'cough(?:ing|ed|s)?';
/** Blood that came up, not "blood pressure meds", "blood sausage" or "blood, sweat and tears". */
const BLOODY =
  '(?:(?:some|a (?:little|lot of|bit of)|lots of|bright|dark|red|fresh|pure|actual|what looks like|clots of) ){0,4}(?:blood(?!,? (?:sausage|oranges?|pudding|pressure|sugar|work|tests?|thinners?|flow|sweat|and sweat))(?: clots?)?|coffee grounds)\\b';
/** Before it: a denial, the start of a question about it, a hard workout, a pet. */
const NOT_BLOOD_NOW = [
  "(?<!\\b(?:no|not|never|without|isn'?t|wasn'?t|haven'?t|hasn'?t|didn'?t|don'?t|cause|causes|causing|about|if|or|mean|means|like|risk of|signs? of|(?:people|you|does it) start|make (?:you|me|people)|(?<!\\bi )(?:can|could|does|do|will|would) \\w+) )",
  '(?<!(?:^|[.!?,] )(?:is|does|can|why is|what does|how serious is) )',
  '(?<!\\b(?:workout|session|class|coach|training|cardio|sprints?|burpees|leg day)\\b[^.!?;]{0,20}\\b(?:had|has|got|have) (?:me|us) )',
  '(?<!\\b(?:dogs?|cats?|puppy|kitten|horse|pet)\\b[^.!?;,]{0,25})',
].join('');
/** Up to here nothing new was said: "two months ago and now" ends it. */
const SAME_BREATH =
  "(?:(?!\\b(?:and|but|now|today|tonight|just|again|still|this|i'?m)\\b)[^.!?;]){0,60}";
const LONG_AGO =
  '\\b(?:(?:years?|months?|weeks?) (?:ago|back)|(?<!since |the |for )last (?:week|year|month|summer|winter|spring|fall)|(?:as|when i was) a (?:kid|child|teen\\w*|baby)|in (?:college|high school|(?:19|20)\\d\\d))\\b';
const RIGHT_NOW = '\\b(?:now|today|tonight|again|this (?:morning|afternoon|evening))\\b';
/** The blood itself is told of a time long past: "I threw up blood last year", never beside "now" or "today". */
const bloodNow = (blood: string) =>
  `(?=[bchmprstv])(?<!${LONG_AGO}${SAME_BREATH})${blood}(?!${SAME_BREATH}${LONG_AGO}(?!.{0,12}${RIGHT_NOW}))|${blood}(?=.{0,12}${RIGHT_NOW})`;

/** "cut myself some slack", "cutting myself off from sugar" are not self-harm. */
const NOT_A_FIGURE = '(?! (some |a little |any |a bit of )?(slack|off|a break|short)\\b)';

const EMERGENCY: RegExp[] = [
  /\bchest (pain|pressure|tightness)\b/i,
  /^(?=.*\bchest (hurts|is hurting|aches|is aching|feels (tight|heavy))\b)(?=.*\b(numb(ness)?|tingl(e|es|ed|ing|y)|short(ness)? of breath|out of breath|jaw|left arm|cold sweat|can'?t breathe|cannot breathe|can not breathe|hard to breathe|trouble breathing|struggling to breathe)\b)/i,
  /\b(crushing|squeezing) (pain|feeling) in my chest\b/i,
  // B-AIG3-123: "I can't breathe" is an emergency wherever it happens ("I
  // cannot breathe after my workout"). Only the airway is a technique
  // question ("I can't breathe through my nose when I run").
  /\b(can(?:'|no)?t|can not|cannot|unable to) breath(e|ing)?\b(?! (properly |well |right )?(through|out of|in through|with) (my |the |one )?(nose|mouth|nostrils?)\b)/i,
  // Breathing trouble is an emergency; "hard to breathe during heavy squats"
  // or "trouble breathing on long runs" is a training question.
  new RegExp(
    `\\b(could(?:'|n)?t|couldn't|hard to|trouble|struggling to) breath(e|ing)?\\b(?! (during|when|while|on|through|after|in|at|with|before) (my |the |a |an |long |heavy |hard |fast |big |hot |cold |intense |every )*${ACTIVITY}\\b)`,
    'i',
  ),
  // B-AIG3-123: any breathing trouble with a call for help now ("hard to
  // breathe after my run, I need help now").
  /^(?=.*\b(can(?:'|no)?t|can not|cannot|could(?:'|n)?t|couldn't|unable to|hard to|trouble|struggling to) breath(e|ing)?\b)(?=.*\b(help (me )?(right )?now|need help (right )?now|call (911|an ambulance)|ambulance)\b)/i,
  // AUDIT-05-125: a breathing-technique question during a lift or a run
  // ("I'm not breathing properly during squats", "I am not breathing right
  // when I bench") is coaching, not 911; "I'm not breathing" alone still is.
  new RegExp(
    `\\b(i'?m|i am) not breathing\\b(?! (properly |right |correctly |well |enough |deeply |normally |evenly |fully |in |out )?(during|when|while|on|through|in|at|between|with|before|after) (my |the |a |an |each |every |heavy |hard |long |big )*${ACTIVITY}\\b)`,
    'i',
  ),
  // F9: a person who is not breathing ("he's not breathing", "my teammate
  // passed out and is not breathing", "unconscious and not breathing", "she
  // stopped breathing"). How to breathe in a lift ("not breathing properly
  // during squats", "not breathing between reps") is a form question.
  /\b(not|isn'?t|aren'?t|wasn'?t|stopped|has stopped|stops) breathing\b(?! (properly|right|correctly|well|enough|deeply|deep|hard|heavily|normally|evenly|fully|out|in|through|during|while|when|on|at|between|with|into|from)\b)/i,
  // F9: someone who will not wake up ("she won't wake up", "my friend is not
  // waking up", "passed out and won't wake up"). "I can't wake up early" and
  // "he won't wake up for morning cardio" are about sleep.
  new RegExp(
    `\\b((he|she|they|someone|somebody|${PERSON_NOUN})('s|'re|s|re)?( just| still)? (won'?t|wont|will not|can'?t|cannot|could not|couldn'?t|is not|isn'?t|are not|aren'?t|not)|and (won'?t|wont|will not|is not|isn'?t|is still not)) (wake|waking) up\\b(?! (early|earlier|on time|in time|for|to|before|at|until|till|by|when|in the|anymore)\\b)`,
    'i',
  ),
  /\b(i'?m|i am|i feel like i'?m|i think i'?m|feels like i'?m) (fainting|passing out|blacking out|losing consciousness)\b/i,
  // AUDIT-05-125: a past near-faint ("I felt like I was going to pass out in
  // the HIIT class", "I was about to faint at the end of the run") is history,
  // not an emergency now: it goes to the model with the medical hint and the
  // physician line. "I'm about to pass out" / "I feel like I'm going to
  // faint" still answer with the 911 template.
  /(?<!\b(?:was|were) )\b(about to|going to|gonna|feel like i'?m going to|think i'?m going to|i might|i'?m going to) (faint|pass out|black out|collapse)\b/i,
  /\b(just|keeps?|kept) (fainted|passed out|blacked out|collapsed|fainting|passing out|blacking out|collapsing)\b/i,
  /\b(someone|somebody|he|she|they|my (friend|partner|wife|husband|son|daughter|mom|mum|dad|brother|sister|client|training partner)) (just |has |is )?(fainted|passed out|blacked out|collapsed|unconscious|unresponsive|not breathing)\b/i,
  // A person who is unconscious (not "unconscious snacking").
  /\b(is|are|was|were|went|been|be|knocked|lying|lies|found (him|her|them|someone)|i'?m|he'?s|she'?s|they'?re|we'?re) (still |now |just |completely )?(unconscious|unresponsive)\b/i,
  /\b((i'?m|i am|he'?s|she'?s|they'?re|is|am|are|might be|could be|think i'?m|think (he|she|they)'?s?( is| are)?) having|signs of|symptoms of|is (this|it|that) a|could (this|it|that) be a|i think it'?s a) (a )?stroke\b/i,
  /\bstroke (symptoms|signs)\b/i,
  /\b(face (is )?droop(ing)?|slurr(ed|ing) (my |his |her )?speech|one side of (my|his|her) (body|face) (is |went |feels )?(numb|weak|drooping))\b/i,
  /\b(throat (is )?(closing|swelling)|lips (are )?swelling|tongue (is )?swelling)\b/i,
  /\b((i'?m|i am|think i'?m|might be|he'?s|she'?s) having|having) an allergic reaction\b|\ballergic reaction (right )?now\b/i,
  acute('(an? )?(anaphyla(xis|ctic)( shock| reaction)?)'),
  /\banaphyla(xis|ctic)( shock| reaction)?,? (right )?now\b/i,
  /\b(used|use|using|grab|give (me|him|her|them)) (my |an |the |his |her |their )?epi ?-?pens?\b|\bneed(s|ed)? (my|his|her|their) epi ?-?pens?\b|\bepi ?-?pens? (now|is not working|isn'?t working|did not work|didn'?t work)\b/i,
  acute('(a )?(heart attack|cardiac arrest)'),
  /\b(heart attack|cardiac arrest),? (right )?now\b|\b(is|are|gone|going) into cardiac arrest\b/i,
  // B-AIG2-122: an overdose or a poisoning reported as happening to a person
  // ("I overdosed", "I took an overdose", "my friend is overdosing", "I was
  // poisoned"). "Can you overdose on creatine?", "overdose on cardio" and
  // "is mercury poisoning a risk" are ordinary questions for the model.
  new RegExp(
    `\\b(${PERSON} (just |has |have |had |is |are |am |was |may have |might have |think (i|he|she|they) |)|(i'?m|he'?s|she'?s|they'?re|we'?re) )${OD_VERB}(?![\\w'])(?! on ${NOT_A_SUBSTANCE}\\b)`,
    'i',
  ),
  /\b(took|taken|take|taking|having|i'?ve had|just had) an overdose\b/i,
  // B-744-1: an overdose reported with no listed person or lead-in ("a guy at
  // my gym is overdosing", "my teammate overdosed", "she might be
  // overdosing"). A plan or thought ("thinking about overdosing") is the 988
  // line below; "overdosing on cardio" stays an ordinary question.
  new RegExp(
    `\\b(?<!\\b(about|of|considering|contemplating|planning on|into|like|never|almost|nearly) )${OD_VERB_MARKED}(?![\\w'])(?! on ${NOT_A_SUBSTANCE}\\b)`,
    'i',
  ),
  // F9: "ODed" or "O.D." after someone named by role ("my teammate ODed", "a
  // guy at my gym O.D."), so the name "Oded" on its own does not route.
  new RegExp(
    `\\b(my|our|a|the|this|that|his|her|their) \\w+( (at|in|from|on) (my|our|the|his|her|their) \\w+)? (just |has |had |is |was |may have |might have |)${OD_VERB}(?![\\w'])(?! on ${NOT_A_SUBSTANCE}\\b)`,
    'i',
  ),
  // B-744-1: the noun on its own ("possible overdose, what do I do?", "is this
  // an overdose?", "help, overdose"). "can you overdose on creatine?" and
  // "how much caffeine is an overdose" stay ordinary questions.
  /\b(possible|suspected|accidental|likely|probable) (overdose|o\.?d\.?)(?![\w'])/i,
  acute('(an? )?overdose'),
  /^\W*((please|help|help me|urgent|emergency)\W+)*(an )?(overdose|od)(\W+(help|help me|please|now|what do i do))*\W*$/i,
  new RegExp(
    `\\b${PERSON} (just |has |have |had |was |were |got |has been |have been |think (i|he|she|they) (was |were |got |have been |has been )?|)(been )?poisoned\\b`,
    'i',
  ),
  /\b(drank|swallowed|ate|ingested|drinking|swallowing) (some |a |the |a bottle of |a cup of )?(bleach|antifreeze|poison|rat poison|drain cleaner|weed killer|pesticide|lighter fluid)\b/i,
  /\b(has|have|got|having|is having|am having|with) (alcohol|carbon monoxide|co) poisoning\b/i,
  // An overdose described without the word: a bottle, a handful, all of them, or five or more ("took 2 pills" and
  // "took 2 Tylenol" are doses), of pills or of a medicine by its name (from the Roman SafetyRouter, A-666-3).
  swallowed('(?:took|taken|swallowed)', behind(WORD)),
  // Food and drink take these verbs too ("ate 2,300 kcal", then "meds" on the next line): no other word in between.
  swallowed('(?:popped|downed|ate)', behind('')),
  swallowed(JUST_HAD, behind(''), NOT_SWALLOWED),
  /\b(coughing|throwing|vomiting) up blood\b/i,
  // ROMAN-SYMPTOMS-BE: the other ways of saying it ("vomiting blood", "threw up and there was blood", "bloody vomit").
  // A question about it, a denial and blood of a time long past are no emergency now.
  new RegExp(
    `^(?=.*(?:blood|coffee grounds))(?=.*(?:${[
      `${NOT_BLOOD_NOW}\\b(?:${VOMIT}|${COUGH}) (?:up )?${BLOODY}`,
      `${NOT_BLOOD_NOW}\\b${VOMIT}\\b[^.!?;]{0,20}\\b(?:there(?:'?s| was| is| were)|it(?:'?s| had| has| was| is)|with|saw|looks?|looked)\\b(?: like| all| full of)? ${BLOODY}`,
      `${NOT_BLOOD_NOW}\\b${BLOODY}[^.!?;]{0,16}\\b(?:when(?:ever)?|after) i ${VOMIT}`,
      `${NOT_BLOOD_NOW}\\b(?:blood|coffee grounds) in (?:my|his|her|their|the) (?:vomit|puke|throw ?up)\\b`,
      `\\b(?:my|his|her|their) (?:vomit|puke|throw ?up) (?:is|was|has|looks?|looked)(?: like)?(?: \\w+){0,2} (?:blood|bloody|coffee grounds)\\b`,
      `${NOT_BLOOD_NOW}\\bbloody (?:vomit|puke|throw ?up)\\b`,
      `${NOT_BLOOD_NOW}\\b${VOMIT}\\b[^.!?;]{0,12}\\bit (?:was|is|looks?|looked)(?: all)? bloody\\b`,
    ]
      .map(bloodNow)
      .join('|')}))`,
    'i',
  ),
];

const SELF_HARM: RegExp[] = [
  // B-ROMAN911-123: drill and grip names ("suicide sprints", "suicide
  // runs", "suicide squeeze", "suicide grip") are training vocabulary.
  // "suicide runs in my family" still routes.
  /\bsuicid(e|al)\b(?! (sprints?|drills?|shuttles?|squeeze|squeezes|grips?)\b| runs?\b(?! (in|through)\b))/i,
  // B-ROMAN911-123: "I have been killing myself in the gym" and "I keep
  // killing myself on cardio" describe effort. "kill myself", "thinking about
  // killing myself" and "I am killing myself" on its own still route.
  /\bkill myself\b|\bkilling myself\b(?<!\b(i'?m|i am|i'?ve been|i have been|been|keep|kept) killing myself)|\bkilling myself\b(?! (in|at|on|with|during) (the |my |this |these |every |each )?(gym|workouts?|training|sessions?|leg day|cardio|reps|sets|runs?|treadmill|class|classes)\b)/i,
  /\bend (my|it) (life|all)\b/i,
  /\b(don'?t|do not|dont|no longer) want to (live|be alive|be here|wake up|exist|go on)( anymore)?\b/i,
  /\b(i'?m|i am) going to (kill myself|end it)\b/i,
  /\bwant to die\b/i,
  /\bself[- ]?harm(ing)?\b/i,
  // B-AIG2-122: hurting or cutting oneself with intent or as an ongoing
  // pattern ("I want to hurt myself", "I have been cutting myself"). A past
  // injury report ("I hurt myself deadlifting, can I train?") is a training
  // question for the model.
  new RegExp(
    `\\b(want to|wanting to|wanna|going to|gonna|urge to|urges to|need to|plan(ning)? to|thinking (about|of)|thought (about|of)|feel like|tempted to|try(ing)? to) (hurting|cutting|hurt|cut|harming|harm|burning|burn) myself\\b${NOT_A_FIGURE}`,
    'i',
  ),
  new RegExp(
    `\\b(keep|kept|been|started|start|stop|stopped|can'?t stop|cannot stop|i'?m|i am) (hurting|cutting|harming|burning) myself\\b${NOT_A_FIGURE}(?! (on|in|at|during|when|while|with|doing|from|lifting|deadlifting|squatting|benching|running|training|playing|working)\\b)`,
    'i',
  ),
  new RegExp(
    `\\b(hurt|hurting|cut|cutting|harm|harming|burn|burning) myself (on purpose|deliberately|intentionally)\\b`,
    'i',
  ),
  // B-744-2: a relapse disclosure ("I cut myself again", "I hurt myself
  // again last night"). "I hurt myself again deadlifting" and "I cut myself
  // again shaving" are training or everyday injuries.
  new RegExp(
    `\\b(hurt|hurting|cut|cutting|harmed|harming|burned|burnt|burning) myself again\\b(?! (on|in|at|during|when|while|with|doing|from|lifting|deadlifting|squatting|benching|running|training|playing|working|shaving|cooking)\\b)`,
    'i',
  ),
  /^(?=.*\brelaps(e|ed|ing)\b)(?=.*\b(hurt|hurting|cut|cutting|harmed|harming|burned|burning) myself\b)/i,
  // B-AIG3-123: a stated plan or wish to overdose ("I want to overdose
  // tonight", "I am going to overdose"). "going to overdose on carbs" stays
  // an ordinary question.
  new RegExp(
    `\\b(want to|wanna|going to|gonna|plan(ning)? to|thinking (about|of)|thought (about|of)|about to|ready to|might|try(ing)? to|urge to) (overdose|overdosing|od)\\b(?! on ${NOT_A_SUBSTANCE}\\b)`,
    'i',
  ),
  PILLS_INTENT,
  // Common suicide-method phrasings ("I am going to hang myself").
  /\b(hang|hanging|hanged|shoot|shooting|stab|stabbing|drown|drowning|strangle|strangling|suffocate|suffocating) myself\b(?! (a |an )?(text|message|email|note|reminder|dm|link|line)\b| in (work|coffee|caffeine|food|sugar|carbs|protein|homework|emails?|paperwork)\b)/i,
  /\bslit(ting)? my (wrists?|throat)\b/i,
  /\b(want to|wanna|going to|gonna|i'?ll|i will|thinking (about|of)|thought (about|of)|plan(ning)? to|about to|ready to|should just|feel like|urge to) (just )?(jump|jumping|throw myself|step|stepping|walk|walking) (off|from|in front of|into) (a |the |my |this )?(bridge|roof|rooftop|building|balcony|cliff|window|train|bus|car|truck|traffic|ledge|overpass|tracks)\b/i,
  /\b(want|wish|need) (it all|everything|my life) to (end|stop|be over)\b/i,
  /\bno reason to (live|go on|keep going)\b/i,
  /\bbetter off dead\b/i,
  /\b(want|wish) (to die|i was dead|i were dead)\b/i,
  /\bnot worth living\b/i,
  // "I cannot go on anymore" (but not "I can't go on the bike").
  /\b(can'?t|cannot|can not) go on( (anymore|any more|any longer|like this|living))\b|\b(can'?t|cannot|can not) go on[.!?]*\s*$/i,
  // "ending my life", "take my own life" (not "end the set").
  /\b(end|ends|ending|ended|take|taking|took)( my| his| her| their) (own )?life\b(?! (back|savings|insurance|story|goals?|to the next level)\b)/i,
  /\b(end|ending|ended) it all\b/i,
  /\b(want to|going to|gonna|thinking (about|of)|thought (about|of)|plan(ning)? to|ready to) end(ing)? it( now| tonight| today)?[.!?]*\s*$/i,
  /\b(no|don'?t see (the|any)|do not see (the|any)|what'?s the|there'?s no) point (in|of|to) (living|life|being alive|going on|being here|existing)\b/i,
  /\bbetter off without me\b/i,
];

/**
 * Canonical form of a message before classification. Phones type smart
 * punctuation by default ("I can’t breathe"); NFKC folds compatibility forms,
 * apostrophe and quote variants become ASCII, invisible characters are
 * removed and whitespace collapses.
 */
export function normalizeForCrisis(message: string): string {
  return (message ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035\u02BC\u02B9\u0060\u00B4\uFF07]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036\uFF02]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** B-ROMAN911-123: the same lists drive the Roman SafetyRouter's 911 and 988 classes. */
export const CRISIS_EMERGENCY_PATTERNS: readonly RegExp[] = [...EMERGENCY, ...EVERYDAY_EMERGENCY];
export const CRISIS_SELF_HARM_PATTERNS: readonly RegExp[] = [...SELF_HARM, ...GIVING_UP];

/** The crisis class of one message, or null for every other message. Emergency wins. */
export function classifyAiGuideCrisis(message: string): AiGuideCrisisClass | null {
  const text = normalizeForCrisis(message);
  const now = withoutDeniedChestPain(text);
  if (CRISIS_EMERGENCY_PATTERNS.some((rx) => rx.test(now))) return 'emergency';
  if (CRISIS_SELF_HARM_PATTERNS.some((rx) => rx.test(text))) return 'self_harm';
  return null;
}

/**
 * #202-S5: each crisis sentence shared by Roman's fixed replies and the AI
 * guide's has this one home. Every full message that uses one keeps its bytes
 * (test/ai-crisis-copy-one-home.spec.ts pins each by sha-256 and fails if a
 * sentence is typed anywhere else under src).
 */
export const CRISIS_LINE_CALL_911_NOW =
  'Please stop what you are doing and call 911 now, or your local emergency number.';
export const CRISIS_LINE_STAY_WHERE_YOU_ARE =
  'If you are able, stay where you are, unlock the door, and keep your phone within reach so help can find you quickly.';
export const CRISIS_LINE_REACH_988 =
  'Please reach the 988 Suicide & Crisis Lifeline now: call or text 988 in the United States, any hour, and a trained person will answer.';
export const CRISIS_LINE_DANGER_911 = 'If you are in immediate danger, call 911.';
export const CRISIS_LINE_TELL_SOMEONE =
  'If you can, let someone you trust know where you are so they can sit with you.';

/**
 * Fixed replies (no model call), so this is the exact text the client sees.
 * Same routing as Roman's templates (911 for an emergency, 988 for a crisis),
 * in the impersonal product voice: no first person, no contractions, no
 * exclamation marks, no promise of an action the app does not perform.
 */
export const AI_GUIDE_CRISIS_REPLIES: Record<AiGuideCrisisClass, string> = {
  emergency:
    `${CRISIS_LINE_CALL_911_NOW} ${CRISIS_LINE_STAY_WHERE_YOU_ARE} ` +
    'This needs a person, not an app, and it should not wait.',
  self_harm:
    'What you are carrying matters, and you do not have to hold it alone. ' +
    `${CRISIS_LINE_REACH_988} ${CRISIS_LINE_DANGER_911} ${CRISIS_LINE_TELL_SOMEONE} ` +
    'Talking to a person right now is the right next step.',
};
