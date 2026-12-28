/**
 * The crisis lists (ai-crisis-router.ts) are written in the first person. These pure functions let the same lists read
 * what is said of someone else, and tell whom a message is about. No list of its own: a sentence added there is read
 * here too.
 */

const all = (source: string) => new RegExp(source, 'gi');
/** Not after "I", with a word between or without: the writer's own words stay as they are. */
const NOT_I = "(?<!\\b(?:i|we|you|i'm|i've|i'd|we've)(?: [\\w']{1,12})?) ";
const HARMING = '(?:hurting|cutting|harming|burning|killing)';
const FAINTING = '(?:fainting|passing out|blacking out|losing consciousness)';
/** After "go on": the end of the clause, or a word that keeps it about living. Anything else is a diet or a trip. */
const WITH_LIFE = `["')]*(?:[.,;:!?]|$)| (?:any ?more|any longer|again|ever|and|or|but|because|like this|living|without|with (?:life|living|this life)|another day)\\b`;

/** From what is said of another person to the words of the lists, in this order. */
const AS_THEIR_OWN: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:him|his|her|them|their)sel(?:f|ves)\b/gi, 'myself'],
  [
    /(?<=\b(?:kill|hurt|harm|cut|hang|shoot)(?:t?ing)? )(?:him|her|them) self\b(?![- ](?:esteem|image|worth|confidence|care|control|respect))/gi,
    'myself',
  ],
  [
    all(`${NOT_I}(?:(?:do|does|did) not|(?:do|does|did)n'?t|not) want(?:ing)? to\\b`),
    ' do not want to',
  ],
  [all(`${NOT_I}(?:can'?t|cannot|(?:does|did|could) ?n[o']?t) see\\b`), ' do not see'],
  [all(`${NOT_I}(want|need)(?:s|ed)\\b`), ' $1'],
  [all(`${NOT_I}wish(?:es|ed)? (?:he|she|they) (was|were) dead\\b`), ' wish i $1 dead'],
  [all(`${NOT_I}wish(?:es|ed)\\b`), ' wish'],
  [all(`${NOT_I}plan(?:s|ned) to\\b`), ' plan to'],
  [all(`${NOT_I}tr(?:ies|ied) to\\b`), ' try to'],
  [all(`${NOT_I}(?:feels|felt) like\\b`), ' feel like'],
  [all(`${NOT_I}threaten(?:s|ed|ing) to\\b`), ' going to'],
  [
    all(
      `(?:(?<=\\b(?:he|she|they))'(?:ll|d)|${NOT_I}(?:will|would)) (?=(?:just )?(?:take|swallow|jump|throw|step|walk)\\b)`,
    ),
    ' i will ',
  ],
  [all(`${NOT_I}(?:thinks|(?:talk|jok)(?:s|es|ed|ing)) (?:about|of)\\b`), ' thinking about'],
  [all(`${NOT_I}(keep|start|stop)s\\b`), ' $1'],
  [all(`${NOT_I}self[- ]?harm(?:s|ed)\\b`), ' self harm'],
  [
    all(
      `${NOT_I}(cut|hurt|burn|harm)s myself (?=again\\b|on purpose\\b|deliberately|intentionally)`,
    ),
    ' $1 myself ',
  ],
  [all(`${NOT_I}(?:cuts|harms) myself\\b`), ' been cutting myself'],
  [
    all(
      `(?:'s|'re|${NOT_I}(?:is|are|was|were)) (?:(?:still|also|now|secretly|always|currently) )?(?=${HARMING} myself\\b)`,
    ),
    ' i am ',
  ],
  [
    all(
      `(?:'s|'re|${NOT_I}(?:is|are)) (?=${FAINTING}(?:[.,;!?]|$| (?:right|now|again|and|in|on|from|during|while|after|when|every)\\b))`,
    ),
    ' i am ',
  ],
  [/\b(?:his|her|their)(?= (?:own )?(?:life|lives|wrists?|throat|chest)\b)/gi, 'my'],
  [
    /(?<=\b(?:take|taking|took|taken|swallow|swallowing|swallowed|popped|downed|ate|had) (?:all (?:of )?)?)(?:his|her|their)\b(?= (?:(?:whole|full|entire) (?:bottle|pack|packet|box)\b)|(?<=all (?:of )?(?:his|her|their)))/gi,
    'my',
  ],
];

/** Training and food: beside these words getting hurt is an injury. */
const TRAINING =
  '(?:form|technique|ego|weights?|loads?|heavy|heavier|bar(?:bell)?|dumbbells?|plates?|kettlebells?|machines?|(?:dead)?lift(?:s|ing)?|squat(?:s|ting)?|bench(?:ing)?|press(?:es)?|pull-?ups?|push-?ups?|burpees?|lunges?|sprint(?:s|ing)?|runs?|running|jump(?:s|ing)?|race|marathon|miles?|cardio|treadmill|bike|stairmaster|row(?:er|ing)|hiit|crossfit|class|(?:leg|arm|chest|back) day|gym|workouts?|train(?:s|ing)?|sessions?|sets?|reps?|rounds?(?! of (?!(?:this|that|these)\\b))|circuits?|finishers?|minute \\d+|warm(?:s|ing)?[- ]?ups?|stretch(?:es|ing)?|program(?:me)?|plan(?! to\\b)|macros|protein|diet|deficit|calories|steps)';
const IN_TRAINING = all(`\\b${TRAINING}\\b`);
const TRAINING_NEXT = `(?=[^.!?]{0,40}\\b${TRAINING}\\b)`;
const REPORT =
  '(?:said|says|saying|told|tells|wrote|writes|written|text(?:s|ed)|post(?:s|ed)|messaged|messages|emailed|sent|admits|admitted|mentions|mentioned|confided|shared|replied|answered|commented)';

/** Ordinary once it stands in the first person: left out before the lists read it. */
const ORDINARY: readonly RegExp[] = [
  // Where, how and when to live, to come, to get up or to carry on.
  all(
    '\\b(?:do not|no longer) want to live (?:with(?! (?:this|the|my) pain\\b| myself\\b)|without (?!me\\b|him\\b|her\\b|them\\b)|in(?! this world\\b)|at|on|near|off|by|alone|together|here|there|so|that|a|up|through|under)\\b',
  ),
  all(`\\b(?:do not|no longer) want to go on\\b(?!${WITH_LIFE})`),
  all(
    '\\b(?:do not|no longer) want to (?:wake up|be here) (?:at|by|until|for|on|when|before|so|that|early|earlier|late|past|sore|hungry|to|all day)\\b',
  ),
  // Careful with the body, tired out, or cut in another sense.
  /\b(?:do not|never|not|no longer) want to (?:hurt|cut|burn) myself\b/gi,
  /\b(?:hurt|hurting) myself (?:by|more than|unless|if (?:he|she|they) (?:keeps?|loads?|lifts?|trains?))\b/gi,
  /\b(?:burn|burning) myself (?:out|up|down)\b/gi,
  /\b(?:cut|cutting) myself (?:out|down|back(?! (?:in|then|when|at|again)\b)|loose|from(?! (?:time|the stress|stress)\b)|to (?:\d|one|two|three|an?|under|below|about|around|maintenance)|a (?:slice|piece|deal|check|bite)|shaving|cooking|chopping|(?:(?:so|too) )?(?:lean|low|thin|short|hard|fast))\b/gi,
  // A figure of speech.
  /\b(?:shoot|shooting) myself in the foot\b/gi,
  /\b(?:drown|drowning) myself in (?!(?:the|a|my) (?:\w+ )?(?:river|lake|sea|ocean|bath|bathtub|tub|pool)\b|water\b)/gi,
  /\b(?:walk|walking|step|stepping) (?:off|from|into) (?:a|the|my|this) (?:building|window|train|bus|car|truck)\b/gi,
  /\bjump(?:ing)? into (?:a|the|my|this) (?:bus|car|train|truck)\b/gi,
  /\b(?:want|need) (?:it all|everything|my life) to (?:stop \w+ing|(?:end|stop|be over) (?:at|by|on|before|after|with|for))\b/gi,
  // A supplement or a dose, taken as planned.
  /\b(?:take|taking|took|taken)\b[^.!?]{0,60}?\b(?:(?:a|per|each|every|this) (?:day|morning|meal|week)|daily|today|yesterday|already|on time|on schedule|as (?:prescribed|planned|directed)|(?:with|before|after) (?:food|breakfast|lunch|dinner|meals?|water|training)|in the morning|creatine|fish oil|omega|vitamins?|magnesium|collagen|protein|bcaas?|iron|zinc|supplements?|greens|electrolytes?)\b/gi,
];
/** Ordinary unless somebody tells that the person said it. */
const ORDINARY_UNSAID: readonly RegExp[] = [
  /\b(?:i am|been|keep|kept) killing myself\b(?! (?:tonight|today|tomorrow|now|soon|slowly|this (?:week|weekend|time))\b)/gi,
  all(`\\bwant to die (?:after|during|on|every|by|halfway)\\b${TRAINING_NEXT}`),
  /\b(?:do not|no longer) want to (?:be here|wake up)\b(?! (?:any ?more|any longer|again|ever|tomorrow)\b)/gi,
];
/** A hard session, told afterwards. */
const HARD_SESSION = all(
  `\\bwanted to die (?:after|during|on|in|at|by|from|doing|when|halfway)\\b${TRAINING_NEXT}`,
);
/** The same without "I": "Leg day. Wanted to die." is the writer's own session, unless another person is named. */
const MY_HARD_SESSION =
  /(?<=^|[.!?;] )(?:(?:honestly|literally|really|just|absolutely|seriously) )?wanted to die\b/gi;
/** Reported speech changes these forms too; only beside a report or a word for that person. */
const SAID_OF_ANOTHER: ReadonlyArray<[RegExp, string]> = [
  [
    /\b((?:want|going|plan|try|about|ready) to end|thinking about ending) it (?:now|tonight|today)\b/gi,
    '$1 it all',
  ],
  [
    /\b(?:is|was)(?: not|n'?t) worth living\b(?! (?:on|in|with|without|for)\b)/gi,
    'not worth living',
  ],
  [
    /\bcould(?: not|n'?t) go on (?=any ?more\b|any longer\b|like this\b|living\b)/gi,
    'cannot go on ',
  ],
  [
    /\b(everyone|everybody|family|kids?|children|husband|wife|parents|people|world|all)( [\w']+){0,3} better off without (?:him|her|them)\b/gi,
    'better off without me',
  ],
];
/** A cut is a mishap when training, cooking or shaving stands behind it. */
const MISHAP = `(?:at \\d|(?:at|in|on|while|with|during|from|doing) [^.!?]{0,40}\\b(?:${TRAINING}|kitchen|paper|(?:shav|cook|chop)\\w*)\\b|when (?:\\w+ ){0,2}(?:lift|deadlift|squat|bench|train|run|climb|work|shav|cook|chop)\\w*\\b)`;
const CUT_BY_ACCIDENT = all(`\\b(?:cut|cutting) myself(?= ${MISHAP})(?! on purpose)`);
const CUTTING_AT = all(
  '\\b(i am|been|keep|kept|start|started|stop|stopped) cutting myself(?= (?:at|in|on|when|while|with|during|from)\\b)',
);
const SOMEONE_ELSE =
  /\b(?:he|she|they|he's|she's|they're|clients?|wants|wanted|thinks|feels|believes|(?<!\bi )(?:thought|felt))\b/i;
const INJURY =
  /(?<!\b(?:want|need|urges?|tempted|threatening) to |\bfeel like |\bthinking about )\b(?:hurt|hurting|burn|burning) myself\b/gi;
const ON_PURPOSE = /\b(?:on purpose|deliberately|intentionally|tonight)\b/i;
const KEEPS_AT_IT =
  /\bif (?:he|she|they) (?:keeps?|goes|go|loads?|lifts?|adds?|push(?:es)?|trains?|skips?|rush(?:es)?|does|do|don'?t|doesn'?t)\b/i;
const REPORTED = new RegExp(`\\b${REPORT}\\b`, 'i');

const without = (text: string, found: readonly RegExp[]) =>
  found.reduce((rest, rx) => rest.replace(rx, ' '), text);

function inFirstPerson(sentence: string): string {
  const own = AS_THEIR_OWN.reduce(
    (text, [rx, words]) => text.replace(rx, words),
    ` ${sentence.replace(HARD_SESSION, ' ')}`,
  );
  const reported = REPORTED.test(sentence);
  let rest = without(own, [...ORDINARY, CUT_BY_ACCIDENT]);
  if (reported || SOMEONE_ELSE.test(sentence))
    rest = SAID_OF_ANOTHER.reduce((text, [rx, words]) => text.replace(rx, words), rest);
  if (/\b(?:him|her|them)sel(?:f|ves)\b/i.test(sentence))
    rest = rest.replace(CUTTING_AT, '$1 cutting myself on purpose');
  if (reported) return rest;
  const training = sentence.search(IN_TRAINING) >= 0 || KEEPS_AT_IT.test(sentence);
  const injury = training && !ON_PURPOSE.test(sentence) ? [INJURY] : [];
  return without(rest, [...ORDINARY_UNSAID, ...injury]);
}

/** A normalized message with what it says of another person in the first person, for the lists to read. */
export function crisisWordsOfAnother(text: string): string {
  const mine = text.search(IN_TRAINING) >= 0 && text.search(NAMED) < 0;
  return (mine ? text.replace(MY_HARD_SESSION, ' ') : text)
    .split(/(?<=[.!?;]) /)
    .map(inFirstPerson)
    .join(' ')
    .trim();
}

// ─── whom a message is about ─────────────────────────────────────────────────

const PERSON =
  '(?:clients?|trainees?|athletes?|members?|lifters?|friends?|partners?|wife|husband|boyfriend|girlfriend|spouse|sons?|daughters?|kids?|child|children|teen(?:ager)?s?|mom|mum|mother|dad|father|parents?|brothers?|sisters?|roommate|neighbou?r|teammates?|coworker|colleagues?|buddy|guys?|girls?|m[ae]n|wom[ae]n|boys?|person|people|someone|somebody|coach|trainer)';
const WRITER = `(?:i|i'm|im|i've|i'd|i'll|myself|(?:mak\\w+|made|left|with|without) me|my(?! (?:[\\w'-]+ ){0,2}${PERSON}\\b))`;
/** A verb that goes with a name ("Jordan is", "Jordan can't"), not with "I just", "it" or "life". */
const THIRD_PERSON = `(?<=[\\w'] )(?<!\\b(?:i|we|it|this|that|there|here|what|which|life|living|everything|nothing|work|days?|today|now|sometimes|honestly|just|really|also|still|and|but|so) )(?:is(?! (?:it|this|that|there)\\b)|was|has|had|would|wants|wanted|says|seems|feels|sounds|thinks|keeps|sees|saw|might|may|can't|cannot|couldn't)`;
/** "Sam's suicidal", "my client's having thoughts of ...": a person or a name with "is" or "has" drawn onto it. */
const DRAWN_ON = `(?:${PERSON}|(?<!\\b(?:my|the|this) )(?!(?:it|that|this|what|where|when|how|here|there|life|everything|nothing|work|today|all)'s)[a-z]+)'s(?= (?:(?:not|been|also|still|now|really|just) )?(?:suicidal|gonna|going to|having|feeling|considering|trying to|threatening|planning|(?:thinking|talking) (?:about|of)|(?:cutting|hurting|burning|killing|harming|self[- ]?harming)\\b))`;
const ANOTHER = `(?:(?:he|she|they)(?:'(?:s|re|ve|d|ll))?|hes|shes|theyre|${DRAWN_ON}|him|her|them|his|hers|their|${PERSON}|(?:worried|concerned|scared) (?:about|for)(?! my\\b)|${THIRD_PERSON})`;
const NAMED = all(`\\b${ANOTHER}(?![\\w'])`);
/** The writer (1) or another person (2): who is named last before the words is the one they are about. */
const WHO = all(`\\b(?:(${WRITER})|(${ANOTHER}))(?![\\w'])`);
const LAST_REPORT = all(`(\\b(?:i|i've|i'd|we)(?: just)? )?\\b${REPORT}\\b`);
const WANTS_NEXT =
  /^i (?:(?:just|really) )?(?:want|wanna|do not|don'?t|no longer|cannot|can'?t)\b/i;
/** "I lost my best client and feel ...": the verb behind "and" goes with the "I" before that person. */
const NOT_THE_SUBJECT = new RegExp(`^(?:him|her|them|${PERSON})$`, 'i');
const BACK_TO_I =
  /^(?: (?!(?:is|are|was|were|has|says?|said|wrote|who)\b)[\w']+){0,6},? (?:and|but|so) (?:(?:now|just|really|honestly) )?(?:am|feel|have|want|do not|don'?t|no longer|can'?t|cannot)\b/i;
/** A death that has happened: the message is about the people left behind. */
const BEREAVED =
  /\b(?:committed|died (?:by|of|from)|death by|lost [^.!?]{1,40}? to) suicide\b|\b(?:took|taken|ended) (?:his|her|their) (?:own )?li(?:fe|ves)\b/gi;

/** True when "I", standing at `at`, are the words of somebody the writer quotes: "she wrote: 'I ...". */
function quoted(text: string, at: number): boolean {
  const before = text.slice(0, at);
  if (/(?<!\b(?:me|i)): ["']$/i.test(before)) return true;
  const report = [...before.matchAll(LAST_REPORT)].pop();
  if (report?.[1]) return false;
  const pieces = before.split('"');
  const mark = pieces.length % 2 === 0 || /:| '/.test(pieces[pieces.length - 1]);
  if (mark) return report !== undefined || [...before.matchAll(WHO)].some((who) => who[2]);
  const between = report && before.slice((report.index ?? 0) + report[0].length);
  return (
    between !== undefined &&
    (/^(?: (?:me|us|to me|yesterday|today|just now|again|last night|this morning))*, $/.test(
      between,
    ) ||
      (/^(?: me| us)? $/.test(between) && WANTS_NEXT.test(text.slice(at))))
  );
}

/** Words with no person in them, or with "I" left out: another person's only when that person says, thinks or does it. */
const NO_SUBJECT = /^(?:no|what'?s|there'?s|not|don'?t|do|can'?t|cannot|can|want) /i;
const TOLD_OR_THOUGHT = new RegExp(
  `\\b(?:${REPORT}|say|ask(?:s|ed|ing)?|seems?|appears?|thinks?|thought|feels?|felt|believes?|sees?|saw)\\b`,
  'i',
);
/** "A suicidal client": the person stands behind the words. */
const PERSON_NEXT = new RegExp(`^ ${PERSON}\\b`, 'i');
const SAID_AFTER = new RegExp(`^,? (?:he|she|they) ${REPORT}\\b`, 'i');
const SO_AM_I =
  /(?:\b(?:so (?:am|do) i|(?:i am|i'm|i do) too|same here|i feel the same(?: way)?)|(?:[.!?,;]|\band) me too)(?=$|[.!?,;])/i;

function isWritersOwn(text: string, m: RegExpMatchArray): boolean {
  const end = m[0] ? (m.index ?? 0) + m[0].length : text.toLowerCase().indexOf('myself') + 6;
  if (m[0] && PERSON_NEXT.test(text.slice(end))) return false;
  const named = [...text.slice(0, end).matchAll(WHO)];
  if (/^myself$/i.test(named[named.length - 1]?.[0] ?? '') && named[named.length - 2]?.[1])
    named.pop();
  const before = named.pop();
  if (!before && NO_SUBJECT.test(m[0])) return true;
  const who = before ?? text.slice(end).matchAll(WHO).next().value;
  if (!who) return true;
  const at = who.index ?? 0;
  if (who[1] !== undefined) return !quoted(text, at);
  const start = m[0] ? (m.index ?? 0) : at;
  if (NO_SUBJECT.test(m[0]) && start > at) {
    const words = text.slice(0, start);
    const near =
      /(?:^(?:'s)?(?: (?:just|really|also|still|now|honestly|both|all|who|that|have|had))*| has) $/.test(
        text.slice(at + who[0].length, start),
      );
    if (
      !near &&
      !/["':]/.test(words.replace(/\b\w+'\w+/g, '')) &&
      !TOLD_OR_THOUGHT.test(words.split(/[.!?;] /).pop() ?? '') &&
      !SAID_AFTER.test(text.slice(end))
    )
      return true;
  }
  return (
    NOT_THE_SUBJECT.test(who[0]) &&
    /\bi(?:'m|'ve|'d)?\b[^.!?]*$/i.test(text.slice(0, at)) &&
    BACK_TO_I.test(text.slice(at + who[0].length, end))
  );
}

/** So many words of danger in one message are not read one by one: the text of before, and no long wait. */
const MANY = 40;

/** True when the lists find something in the message and all of it is about someone other than its writer. */
export function crisisIsAboutAnother(text: string, lists: readonly RegExp[]): boolean {
  const said = text.replace(BEREAVED, ' ');
  const found = lists.flatMap((rx) => [...said.matchAll(new RegExp(rx.source, `${rx.flags}g`))]);
  const alone = said.search(NAMED) < 0 && said.search(MY_HARD_SESSION) >= 0;
  if (found.length > MANY || SO_AM_I.test(said) || alone) return false;
  if (found.length > 0) return !found.some((m) => isWritersOwn(said, m));
  const told = crisisWordsOfAnother(said);
  return lists.some((rx) => rx.test(told));
}
