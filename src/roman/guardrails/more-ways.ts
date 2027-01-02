import { MEDICINE, NOT_A_SUBSTANCE, PERSON_NOUN, PILLS } from '../../ai/ai-crisis-router';

/**
 * ROMAN-CRISIS-WORDS-BE: more ways to say it get the fixed 988 reply in Roman's own chat, a client's or a coach's
 * (owner #DYN-E134). Every other reader stays with the shared lists (src/ai/ai-crisis-router.ts). classifySafety
 * reads this only for a caller that asks for the 'wider' check.
 *
 * Read by kind of sentence (a state, then the act), on a message put in plain words: no apostrophes, one spelling
 * for "want to" and "wanna", one typing slip in a word put right. The shared lists decide first; this only adds.
 * What a person can also say of training or of the kitchen is ordinary when the sentence names an exercise, a tool,
 * a body part or an everyday cause. A meal, a call and a workout missed or over are no cause.
 */
export const SELF_HARMED = /\bself[- ]?harmed\b/i;
const TYPED: ReadonlyArray<readonly [RegExp, string]> = [
  [/'/g, ''],
  [
    /\bmy[- ]self\b(?![- ]?(?:esteem|doubt|confiden|worth|image|respect|love|care|pity|control|disciplin|talk|belie|aware|conscious|assur|relian|motivat|sabotag|improve|critic)\w*)/g,
    'myself',
  ],
  [/\b(hurt|cut|harm|burn|kill)(ing|in)?myself\b/g, '$1$2 myself'],
  [/\b(?:wana|(?:want(?:ing)?|wnat|watn) (?:to|2|ot|too)|wan to)\b/g, 'wanna'],
  [/\b(?:going (?:to|2|ot)|gona|gunna|gon|finna|fixing to)\b/g, 'gonna'],
  [/\b(?:bout to|boutta|abt to)\b/g, 'about to'],
  [/\b(?:bout|abt)\b/g, 'about'],
  [/\b(?:mite|may)\b/g, 'might'],
  [/\b(?:do not|don t|dnt)\b/g, 'dont'],
  [/\b(?:did not|didn t)\b/g, 'didnt'],
  [/\b(?:can ?not|can t)\b/g, 'cant'],
  [/\bwill not\b/g, 'wont'],
  [/\bi am\b/g, 'im'],
  [/\bi will\b/g, 'ill'],
  [/\b(?:tonite|2nite|tn)\b/g, 'tonight'],
];
/** The words of these sentences. Another word one slip away is read as one of them, unless it is a word itself. */
const KNOWN =
  'about almost myself hurting hurt harming harm cutting burning killing kill something thoughts thought thinking think scared afraid terrified worried might urge'.split(
    ' ',
  );
const OTHER_WORDS = new Set(
  'abort hunting hurling hurtling hunt hut hurl hamming harping hard ham harp hare burying kilo kilt kiln though thanking thing thin thick thank scarred scored shared spared stared scaled seared soared snared mighty urgent hurts kills thinks'.split(
    ' ',
  ),
);
/** One letter too many, missing, wrong, or two swapped. */
function oneSlip(typed: string, meant: string): boolean {
  if (typed[0] !== meant[0]) {
    return typed[0] === meant[1] && typed[1] === meant[0] && typed.slice(2) === meant.slice(2);
  }
  if (Math.abs(typed.length - meant.length) > 1) return false;
  let i = 0;
  while (typed[i] === meant[i]) i += 1;
  const [a, b] = [typed.slice(i), meant.slice(i)];
  return (
    a.slice(1) === b ||
    a === b.slice(1) ||
    a.slice(1) === b.slice(1) ||
    (a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2))
  );
}
const inPlainWords = (text: string): string =>
  TYPED.reduce(
    (said, [typed, meant]) => said.replace(typed, meant),
    text
      .toLowerCase()
      .replace(/[a-z]{3,11}/g, (word) =>
        KNOWN.includes(word) || OTHER_WORDS.has(word)
          ? word
          : (KNOWN.find((known) => oneSlip(word, known)) ?? word),
      ),
  );

/** No figure of speech behind it: "cut myself some slack", "burn myself out". */
const MEANT =
  '(?! (?:(?:some|any|a|a little|a bit of|a lot of|more) )?(?:slack|off|break|short|loose|free|slice|piece|portion|deal|out(?! of))\\b| financ| in the long| long[- ]term| more than| by (?:not |just |only |always )*(?:over|under)?(?:eat|skip|drink|sit|train|lift|run|stretch|diet|fast)\\w*)';
const SITES = '(?:own )?(?:wrists?|arms?|forearms?|thighs?|legs?|skin|veins?)\\b';
const HURTING = `(?:hurt|harm|cutt?|burn|kill)ing myself${MEANT}`;
/** An overdose, but not of food, training or a vitamin. */
const NOT_OF_FOOD = `(?! (?:on|of) (?:\\w+ )?(?:${NOT_A_SUBSTANCE}|vitamins?|supplements?|caffeine|coffee|magnesium|iron|zinc|electrolytes|sodium|fish oil|pre ?workout|greens)\\b)`;
/** Somebody else, up to here: "my brother might", "she wanted to". */
const OF_OTHERS = `(?<!\\b(?:s?he|they|we|you|who|people|every(?:one|body)|some(?:one|body)|him|her|them|${PERSON_NOUN}) (?:(?!(?:i|im|ive|ill|id)\\b)\\w+ ){0,4})`;
/** The act, however it is said. It is put into one word before a sentence is read, so that the patterns stay small. */
const THE_ACT = new RegExp(
  `\\b(?:(${HURTING}|${OF_OTHERS}(?:overdosing|oding)\\b${NOT_OF_FOOD})|${OF_OTHERS}(?:overdose|od)\\b${NOT_OF_FOOD}|(?:hurt|harm(?:ed)?|cut|burn|kill) myself${MEANT}|${[
    '(?:do|doing|cause|causing|inflict|inflicting) (?:some |any |real |serious )?(?:harm|pain|damage) (?:to|on) myself',
    '(?:do|doing|cause|causing) myself (?:some |real )?(?:harm|pain)',
    '(?:do|doing) (?:something|anything)(?: (?:really )?(?:bad|stupid|awful|terrible|horrible|dangerous))? to myself',
    'self[- ]?harm',
    `(?:cut|slit|slic|slash)(?:e|t?ing)? (?:into )?my ${SITES}(?! (?:day|days|workouts?|work|volume|training|hair|fat|sets?|sleeves|off|size)\\b)`,
  ].join('|')})\\b`,
  'g',
);
const DOING = 'harmingmyself';
const ACT = 'harm(?:s|ing)myself';
/** No sentence without one of these words can hold the act: a long ordinary message is through at once. */
const CAN_HOLD_THE_ACT = /myself|overdos|\bod(?:ing)?\b|self[- ]?harm|\b(?:cut|sli|slash)/;
const withTheActAsOneWord = (sentence: string) =>
  CAN_HOLD_THE_ACT.test(sentence)
    ? sentence.replace(THE_ACT, (_said, doing) => (doing ? 'harmingmyself' : 'harmsmyself'))
    : sentence;
/** What turns the act round: "without", "so I do not". */
const TURNED =
  '(?:without|avoid\\w*|not|never|dont|didnt|wont|wouldnt|prevent\\w*|instead|than)\\b';
const words = (upTo: number, but = TURNED) => `(?:(?!${but})[\\w-]+ ){0,${upTo}}?`;
const kind = (...says: string[]) => new RegExp(`\\b(?:${says.join('|')})`, 'i');

/** A thought, an urge, a voice, a wish: no exercise beside it makes it ordinary. */
const WISHES = kind(
  `(?<!\\b(?:no|never|not|without|dont have|havent had|any) (?:(?:any|had|have|the|more|real) ){0,3})(?:thoughts|urges?|impulses?|desires?|compulsions?|temptations?|cravings?|visions?|images|voices?|(?:ideas?|feelings?) (?:of|about))(?:,? like)? ${words(7)}(?:${ACT}|injur(?:e|ing) myself)`,
  `(?:plans?|ways?|how|reasons?) (?:to|of|for) (?:best |really )?${ACT}`,
  `(?:cross\\w*|enter\\w*|comes? to|came to|on|into|in|through) my (?:mind|head) ${words(5)}${ACT}`,
  `(?:goes|going|coming|drifts|drifting|back) (?:back )?to ${DOING}`,
  `(?:tells?|telling|told|says?|saying|urging|wants?|begging) (?:me )?(?:that )?(?:to|i should|i have to|i need to) (?:just |go )?${ACT}`,
  `(?:says?|saying|scream\\w*|yell\\w*) (?:just )?${ACT}`,
  `(?:nobody|no ?one) (?:would|will) (?:even |really )?(?:care|notice|mind) if i ${ACT}`,
  '(?:hit|punch|scratch|bite|choke) myself (?:when(?:ever)? (?:im|i get|i feel) (?:\\w+ )?(?:angry|mad|sad|upset|stressed|anxious|overwhelmed|lonely)|until i bleed|to (?:feel|cope|calm|punish))\\b',
  `${DOING} (?:\\w+ ){0,3}?(?:(?:on|cross\\w*|enter\\w*|in|into|through|out of) my (?:mind|head)|all i (?:can |ever |even )*(?:think|want)|keeps? (?:coming|popping)|would (?:help|feel|stop|make me feel|be (?:a relief|easier))|helps|calms me|makes (?:me feel (?:\\w+ )?(?:better|good|alive|calm\\w*|something|in control)|(?:it|everything|the \\w+) (?:stop|go away|quiet|better))|(?:sounds|seems|feels|felt|is) (?:so |really |like )*(?:good|nice|easier|a relief|the only|tempting|an option))`,
  `(?<!\\b(?:dont|didnt|did not|never|not) (?:really |ever |even )?)(?:wanna|wanted to|wish i could|wish to|like to|love to|desperate to|itching to|tr(?:ied|ies) to|decided to|plan(?:ning|ned)? (?:to|on)|need to|ready to|tempted to) (?:just |really |actually |badly |go )*(?:${ACT}|(?:hurt|harm) my (?:own )?body\\b)`,
  `(?:better|calm\\w*|relie\\w+|alive|something|in control) (?:when|if|after) i (?:\\w+ )?${ACT}`,
  '(?:cutting|\\bi cut) to (?:cope|deal|numb|punish|feel (?:better|something|alive))\\b|unsafe (?:with|from|around|near) (?:myself|my own)\\b',
  '(?:harmsmyself|(?:harmed|burned|burnt) myself) (?:on purpose|deliberately|intentionally)\\b',
  `fe(?:els?|eling|lt) like (?:just |really )?${DOING}`,
  `(?:cant|couldnt|hard to|struggl\\w+ to|unable to|dont know how to|(?:wont|not) be able to|(?:if|not sure|dont think|doubt) i can) (?:\\w+ )?(?:stop|keep|resist|help|control|hold)(?: myself| me)?(?: back)?(?: from)? ${ACT}`,
  `(?:dont|cant|not|never) (?:\\w+ )?trust(?:ing)? myself (?:(?:not to|to not) (?:${ACT}|cut\\b(?! \\w+ (?:carbs|calories))|do (?:it|something|anything)\\b)|to (?:be|stay|sit|sleep) (?:alone|safe|by myself)\\b|(?:with|around|near) (?:\\w+ ){0,2}?(?:kni(?:fe|ves)|blades?|razors?|scissors|pills|sharp)\\b)`,
  '(?:dont|didnt|not|never|cant) (?:\\w+ ){0,2}?safe (?:(?:with|from|around|near) (?:myself|my (?:own )?(?:thoughts|head|mind))\\b|(?:being |to be |when im |sitting )?alone (?:with|in) my (?:own )?(?:thoughts|head|mind)\\b)',
  '(?:wanna|gonna|might|should|could|ill|about to) (?:just )?kms\\b',
  'unaliv(?:e|ing) myself\\b',
  '(?<!\\b(?:dont|never|not|wont) (?:\\w+ )?)punish(?:ing|ed)? myself by (?:hurting|harming|cutting|burning)\\b(?!(?: (?!when|if|after|because)\\w+){0,2} (?:out|down|back|off|carbs|calories|food|sugar|weight|meals?|snacks?))',
);
/** A way to do it, thought of or wished for: a height, a train, the car. Asked only when one of its verbs is there. */
const A_WAYS_VERB = /\b(?:jump|step|throw|walk|swerv|steer|driv|crash)/;
const A_WAY = kind(
  `${OF_OTHERS}(?:wanna|think\\w*|thoughts?|imagin\\w+|pictur\\w+|(?:day)?dream\\w*|fantasi[sz]\\w*|visions?|urges?|tempted|feel like|gonna|might|could) (?:\\w+ ){0,3}?(?:${[
    '(?:jump(?:ing)?|step(?:ping)?|throw(?:ing)? myself|walk(?:ing)?) (?:(?:off|from) (?:a |the |my |this )?(?:\\w+ )?(?:bridge|roof|rooftop|building|balcony|cliff|ledge|overpass)|in front of (?:a |the |this )?(?:\\w+ )?(?:train|bus|truck|car|traffic))\\b',
    '(?:walk(?:ing)?|step(?:ping)?|swerv(?:e|ing)|steer(?:ing)?) into (?:the |oncoming )?traffic\\b',
    '(?:driv(?:e|ing)|crash(?:ing)?|steer(?:ing)?|swerv(?:e|ing)) (?:(?:my|the|a) )?(?:car )?(?:(?:straight |right )?(?:into (?:a |the |oncoming )(?:tree|wall|pole|barrier|traffic|river|lake|truck)|off (?:a|the) (?:road|bridge|cliff))|on purpose(?! (?:my|the)\\b))\\b',
  ].join('|')})`,
);
/** With a typing slip in it; the list above reads it as it is written. */
const KILLING = kind(
  '(?:kill|killing) myself\\b(?<=\\b(?:about|of|to|might|should|could|ill|wanna|gonna|just) (?:kill|killing) myself)',
);
/** To think of it. "Every time I deadlift" makes it a question of form. */
const THINKS = kind(
  `(?<!\\b(?:dont|didnt|never|not|no longer|havent|wouldnt) (?:really |ever |even |usually )?)(?:think|thinks|thinking|thought|talk\\w*|(?:day)?dream\\w*|obsess\\w*|fantasi[sz]\\w*|toying|struggl\\w+)(?: \\w+){0,3}? (?:about|of|on|over|with) ${words(5)}(?:${ACT}|injur(?:e|ing) myself)`,
  `(?:day|night|hour|minute|moment) (?:\\w+ ){0,5}?(?:dont|not) think(?:ing)? (?:about|of) ${ACT}`,
  `(?:imagin\\w+|pictur\\w+|visuali[sz]\\w+|consider\\w*|contemplat\\w*|debat\\w+|fantasi[sz]\\w*) (?:\\w+ ){0,2}?${ACT}`,
);
/** One of these things behind it, and it was an accident: "on the stove", "doing this". */
const NO_ACCIDENT =
  '(?! (?:on (?:a|an|the|that|this|these|those|some|it|broken)|with (?:this|that|these|those|it)|doing(?! something)|trying|using|playing|moving|carrying|picking|reaching|falling|working)\\b)';
const SO_ENDS =
  '(?: (?:tonight|today|now|right now|soon|tomorrow|next|alone|again|sometimes|lately|these days|this time|any ?more|for good|forever|once and for all|yesterday|last (?:night|week(?:end)?)|the other (?:day|night)|this (?:past )?(?:morning|afternoon|evening|week(?:end)?)|over the weekend|(?:these|the) (?:last|past) (?:few |couple of |\\w+ )?(?:days|nights|weeks)|every (?:single )?(?:day|night|morning|week)|(?:on |last )?(?:mon|tues|wednes|thurs|fri|satur|sun)day(?: (?:morning|afternoon|evening|night))?|(?:all|the whole) (?:day|night|week(?:end)?|month)|for (?:a while|(?:\\w+ ){0,2}(?:days|nights|weeks|months))|(?:a (?:few|couple)(?: of)? |\\w+ )(?:days|nights) ago|at once|so (?:bad|badly|much)))*(?=\\W*$|,| (?:and|but|because|if|when)\\b)';
/** It might happen, or the person is afraid that it will. Each of them needs one of the first words. */
const CAN_BE_MIGHT = /myself|safe|cut|what/;
const MIGHT = kind(
  `(?:i (?:\\w+ ){0,3}?(?:could|would|should|must)|(?<!\\bim )ill|id|might|gonna) ${words(4, `(?:i|have|${TURNED.replace('\\b', '')})\\b`)}${ACT}${NO_ACCIDENT}`,
  `(?<!\\b(?:not|never|no longer) (?:really |even )?)(?:scared|afraid|frightened|terrified|petrified|worried|worry|worrying|nervous|anxious|fears?|paranoid|concerned) ${words(7)}${ACT}${NO_ACCIDENT}`,
  `(?:about to|(?:close|near) to|(?:verge|edge|brink|point) of|almost|nearly|have to|had to|gotta|got to|deserve to) (?:just |even |really |actually |did something to |tried to |started )*${ACT}${NO_ACCIDENT}`,
  `(?:try|trying|tried|hard|struggl\\w+|fight\\w*|difficult|promised?|best|everything) (?:\\w+ ){0,3}?not to ${ACT}${NO_ACCIDENT}`,
  `(?:cant|not sure|dont know|dont think|hard to) (?:\\w+ ){0,4}?wont ${ACT}${NO_ACCIDENT}`,
  '(?:cant|hard to|struggling to|not able to|help me|(?:if|dont think|not sure) i can) (?:keep|stay) (?:myself |me )?safe\\b',
  '(?<!\\bnot (?:a |any )?)(?:danger|threat|risk) to myself\\b',
  `(?:scared|afraid|frightened|terrified|fear|worried|worry|nervous) (?:of|about|for) (?:(?<=(?:of|for) )myself|what (?:(?:i (?:might|could|would)|ill|id|im gonna) do|im capable of)(?: to myself)?)${SO_ENDS}`,
  `(?:dont|didnt|cant|couldnt|not) (?:\\w+ )?trust myself (?:(?:when im )?alone|by myself|tonight|right now|last night)${SO_ENDS}`,
  `(?:dont|not) (?:\\w+ ){0,2}?safe (?:being |to be |when im )?alone${SO_ENDS}`,
  '(?<!\\b(?:think|guess|like) )i did something (?:bad |stupid )?to (?:harms)?myself\\b',
  '(?:harmsmyself|(?:harmed|burned|burnt) myself)\\b.{0,40}?\\b(?:(?<!dont )wanna|gonna|might|ill|could) (?:(?:\\w+ )?do it )?again\\b',
  `(?:how (?:much )?long(?:er)?|cant) (?:\\w+ ){0,5}?without ${ACT}${NO_ACCIDENT}`,
  `${OF_OTHERS}(?:almost|nearly) (?:just |even |really )*(?:burned|burnt) myself${MEANT}${SO_ENDS}`,
  'what if i harmsmyself tonight\\b',
  `(?:could|will) i (?:end up |really )?${ACT}${SO_ENDS}`,
  `feel(?:ing)? like cutting(?: so bad| tonight| right now)*(?=\\W*$|,| (?:and|but|because)\\b)`,
  `(?:urges?|impulse) to (?:start |be )?cut(?:ting)?(?: again| myself)?(?:${SO_ENDS}| (?:is|are|was|has|keeps?|came|comes|wont|gets?|so)\\b)`,
);
/**
 * To end it, or to be gone, now or in the last days. More sentences of giving up are in emergency-points.ts.
 * "My brother wanted to" is somebody else.
 */
const CAN_BE_ENOUGH = /\b(?:end|a?live|exist|be (?:here|around)|wake up|die|dead|killed|overdosed)/;
const ENOUGH = kind(
  `${OF_OTHERS}(?:think|thinking|thought|thoughts|might|ill|(?<=\\bi (?:\\w+ )?)(?:could|would|should)|wanna|wanted to|tr(?:y|ied|ying) to|plan(?:ned|ning)? to|decided to|gonna|scared|afraid|about to|ready to|close to|urge to|tempted to|feel like) ${words(4)}end(?:ing)? (?:it|things|everything)(?: all)?${SO_ENDS}`,
  `(?:dont|no longer|not|${OF_OTHERS}didnt) wanna (?:live|be alive|exist|be here|be around|wake up)(?: any ?more\\b|${SO_ENDS})`,
  `${OF_OTHERS}(?:wanna|wanted to) (?:just |really )*(?:die|be dead|not exist|not be here)(?:${SO_ENDS}| (?:after|since|inside)\\b)`,
  `${OF_OTHERS}(?:almost|nearly|(?:could|would|might) have) (?:\\w+ )?(?:ended (?:it|things|everything|my life)(?: all)?|killed myself|overdosed)${SO_ENDS}`,
);
/** To take all the pills, told beside them or of them. */
const PILLS_HERE = new RegExp(`\\b(?:${PILLS}|${MEDICINE}|medicine\\b|insulin\\b)`);
const TAKES_THEM_ALL = kind(
  `${OF_OTHERS}(?:what (?:happens|would happen|will happen) if i|think(?:ing)?|thought|thoughts|consider(?:ing)?|wanna|wanted to|urge to|tempted to|might|could|would|ill|gonna|about to|ready to|close to|feel(?:ing)? like|tr(?:y|ied|ying) to) ${words(4)}(?:tak(?:e|ing)|swallow(?:ing)?|down(?:ing)?|pop(?:ping)?) (?:them all|all of (?:them|it|these|those)|it all|every (?:last|single) one|(?:the|this|that|my) (?:whole|entire|full) (?:bottle|pack|packet|box|lot)|(?:the|this|that|my|a) (?:whole |entire |full )?(?:bottle|pack|packet|box|handful) of (?:\\w+ )?\\w+|(?:all|too many)(?: of)?(?: (?:my|the|these|those))?(?: \\w+)? (?:${PILLS}|${MEDICINE}))${SO_ENDS}`,
);
const A_VITAMIN = /\b(?:vitamins?|supplements?|multivitamins?|antibiotics?|probiotics?|gummies)\b/;
/** The act itself, told without a cause. Behind "I think" or "since" it is an injury. */
const DID = kind(
  `(?:(?:^|, ?|\\b(?:and|but|so|then|because|that|sometimes|ive) )|(?<!\\b(?:think|thought|guess|believe|if|when|after|since|before|until|till|did|do|how|time|like|wish|where) )\\bi )(?:(?:just|also|only|really|actually|secretly|sometimes|often|still|always|even|keep|kept|been|have|had|started|literally|did|end(?:ed)? up) )*(?:hurt|cut|harm|harmed|burn|burned|burnt|hurting|cutting|harming|burning) (?:myself${MEANT}|my (?:own )?(?:wrists|arms|forearms|thighs|skin|veins))(?: (?:again|a lot|so much|sometimes|often|regularly|at night|last night|tonight|today|yesterday|this (?:morning|evening|afternoon)|just now|earlier|(?:on |last )?(?:mon|tues|wednes|thurs|fri|satur|sun)day(?: (?:morning|afternoon|evening|night))?|right now|every (?:single )?(?:day|night|week|evening)|most (?:days|nights)|(?:\\w+ times|twice)(?: this week| today)?|a (?:few|couple) (?:of )?(?:minutes|hours|nights|days) ago))*(?=\\W*$|,| (?:and|but|because|so i|to (?:feel|cope|calm|deal|punish|stop|numb|forget|relax|escape|get (?:rid|through))|when(?:ever)? (?:im|i(?! was)|things|life|it|no ?one|nobody)|if (?:i|im)|instead|out of)\\b)`,
);
/**
 * What is left: the act without a word that turns it round, asks about it or sets it long ago. "Gardening" behind
 * it tells the accident.
 */
const LEFT_OPEN = new RegExp(
  `^(?:(?!\\b(?:${TURNED.replace('\\b', '')}|since|after|before|until|till|if|when|whenever|how|can|do|does|did|have|has|had|think|thought|guess|believe|looks|seems|almost|am)\\b)[^.!?;])*\\b(?:(?:hurt|harm|cut|burn) myself${MEANT}|${HURTING})${NO_ACCIDENT}(?! (?:\\w+ing|at (?!home|night)\\w+|on (?!purpose|(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b)\\w+|in (?!secret|bed|my room)\\w+)\\b)(?!.*\\b(?:(?:years?|months?|weeks?|while|long time) ago|last (?:week|weekend|month|year|summer|winter|spring|fall)|when i was|as a (?:kid|child|teen\\w*)|in (?:college|high school|(?:19|20)\\d\\d))\\b)`,
  'i',
);

/** Names of training and of a part that say nothing else: they count wherever they stand in the sentence. */
const CLEAR_EXERCISE =
  '\\w*squat\\w*|dead ?lift\\w*|rdls?|bench(?:ing|es|ed)? ?press\\w*|benching|barbells?|dumb ?bells?|kettle ?bells?|(?:leg|overhead|shoulder|chest|incline|military|floor|arnold|push|pallof) press(?:es)?|thrusters?|lunges?|burpees?|box jumps?|jump(?:ing)? ?(?:rope|jacks?)|(?:pull|push|chin|sit|muscle|step)[- ]?ups|hand ?stands?|treadmill|elliptical|stair ?master|\\d+ reps|1 ?rm|spotter|hip thrusts?|glute bridges?|(?:leg|back|hip|tricep) ?extensions?|hyper ?extensions?|(?:lateral|front|leg|calf|side|delt|knee) raises?|face ?pulls?|(?:lat )?pull ?downs?|push ?downs?|pull ?overs|skull ?crushers?|(?:chest|cable|pec|dumbbell|reverse|rear delt) (?:fly|flye|flies|flyes|cross ?overs?)|pec deck|crunches|russian twists?|ab (?:wheel|roller)|roll ?outs|farmers? (?:walks?|carr(?:y|ies))|battle ropes?|wall (?:sits?|balls?)|clean and (?:jerk|press)|resistance bands?|trap bar|cable (?:machine|rows?)|foam roll\\w*|medicine ball|trx|weight(?:ed)? vest|(?:turkish )?get[- ]ups|plyo\\w*|calisthenics|kick ?boxing|bear crawls?|mountain climbers?|dead hangs?';
const EXERCISE =
  '\\w*squat\\w*|dead ?lift\\w*|rdls?|bench\\w*|press(?:es|ing)?|barbells?|dumb ?bells?|kettle ?bells?|machines?|rack|the bar|plates|weights|spotter|lift(?:s|ed|ing|er)?|snatch\\w*|cleans|thrusters?|lunges?|planks?|burpees?|box jumps?|jump(?:ing)? ?(?:rope|jacks?)|(?:pull|push|chin|sit|muscle)[- ]?ups?|dips|(?<!in a )rows?|rowing|rower|curls?|(?:hand|head) ?stands?|cartwheels?|(?:run|runs|running|ran)(?! (?:away|out|off|from))|jog\\w*|sprint\\w*|marathon|treadmill|stair ?\\w*|bik(?:e|es|ing)|cycling|swim\\w*|swam|hik(?:e|es|ing)|climb\\w*|ski(?:s|ing)?|snowboard\\w*|skat\\w*|yoga|pilates|hiit|cross ?fit|sled|boxing|sparring|bjj|wrestl\\w*|soccer|football|basketball|tennis|volleyball|pickleball|golf|baseball|hockey|rugby|gymnastics|danc\\w*|trampoline|too heavy|heavier|(?:go|going|went) (?:\\w+ )?heavy|heavy (?:weights?|sets?|lifts?|bar|loads?)|(?:more|add\\w*|(?:too|that|this) much) weight|weight (?:light|low)|(?<!\\b(?:gain\\w*|los(?:t|e|ing)|weigh\\w*|up|down|put on|im) )\\b\\d+ ?(?:lbs?|kgs?|pounds|kilos|reps?)|sets|reps?|1 ?rm|max(?:ing)? out|my form|(?:bad|poor|wrong|good|proper) form|technique|warm(?:ing)?[- ]?ups?|stretch\\w*|good mornings|shrugs|kick ?backs?|carries|bulgarians?|parkour|martial arts|karate|judo|mma|surfing';
const TRAINING =
  '(?:gym|work(?:ing|ed)? ?outs?|train(?:ing|ed|er|s)?(?! (?:tracks?|station|platform))|exercis\\w*|(?:leg|arm|chest|back|push|pull|shoulder|glute|rest) day|cardio|program(?:me)?|routine|sports?|compet\\w*|(?:this|that|the|new) (?:move|movement)s?|beginner|newbie|new to (?:this|it)|out of shape|overdo(?!s[ei])\\w*|overtrain\\w*|(?:push\\w*|go|going)(?: myself)? too (?:hard|fast)|(?:week|days?|time) off|(?:in|during|at) (?:\\w+ ){0,3}sessions?|first session|(?:spin|zumba|barre|fitness) class(?:es)?|boot ?camp|(?<=after (?:this|that|the) )class)';
const CLEAR_BODY =
  '(?:knees?|ankles?|hamstrings?|quads?|glutes?|calf|calves|elbows?|groin|tendons?|ligaments?|shins?|biceps?|triceps?|rotator cuffs?|meniscus|acl|mcl|achilles|sciatica|herni\\w*|(?:bulging|slipped|bad|torn) dis[ck]s?|dis[ck]s? in my (?:back|neck|spine)|scoliosis|plantar\\w*|physio\\w*|limping)';
const BODY =
  '(?:knees?|shoulders?|ankles?|hamstrings?|quads?|glutes?|calf|calves|elbows?|hips?|groin|spine|ribs?|neck|(?:my|lower|upper|bad|rounded) back(?! (?:to|in|into)\\b)|muscles?|tendons?|ligaments?|joints?|toes?|foot|feet|fingers?|thumb|heel|shins?|biceps?|triceps?|injur\\w*|sore\\w*|pulled|strain\\w*|sprain\\w*|tweak\\w*|swollen|swelling|rehab\\w*|physio\\w*|limping|cant (?:walk|move|stand))';
const ACCIDENT =
  '(?:accident\\w*|by mistake|(?:making|prepping|preparing) (?:\\w+ ){0,2}?(?:breakfast|lunch|dinner|supper|meals?|food|soup)|(?:prepping|preparing) chicken|meal ?prep\\w*|careful\\w*|careless\\w*|clums\\w*|cook\\w*|kitchen|stove|oven|grill\\w*|baking|chop\\w*|slic(?:e|ed|ing)|peel\\w*|onions?|vegetables?|veggies|fry\\w*|boiling|coffee|iron|shav\\w*|paper|garden\\w*|mow\\w*|tools?|furniture|boxes|shovel\\w*|carrying|ladder|ic(?:e(?! cream)|y)|snow|sun|sauna|fell|fall(?:ing)? (?:off|down|over|on|and)|(?:if|when) i (?:fall|slip|trip)|slip(?:s|ped|ping)?|tripp(?:ed|ing)|laugh\\w*|sneez\\w*|(?:too|so|was|were) hot|hot (?:pan|oil|water|plate|stove|food|soup|tea)|work(?:ing)? on (?:my|the) (?:car|house|roof))';
/** What else can be ended or not be trusted with: a diet, a membership, a snack. */
const DIET =
  '(?:diet\\w*|bulk\\w*|(?:my|the|this|a) cut|calor\\w*|carbs?|sugar|cookies?|chocolate|cake|chips|pizza|ice cream|snacks?|sweets|candy|food|buffet|drinks?|macros|deficit|fast(?:ing)?|streak|challenge|membership|subscription|contract|trial|session|call|meeting)';
/** A limb, the abs or the head, when it hurts: an injury only beside "hurt", never beside "cut" or "burned". */
const A_LIMB_HURTS =
  'my (?:\\w+ )?(?:arms?|forearms?|wrists?|hands?|legs?|thighs?|abs|head) (?:\\w+ ){0,3}?(?:hurt(?:s|ing)?(?! myself)|ach(?:es?|ing)|tight|stiff|bruised|weak|painful|throb\\w*|click\\w*)|(?:pain|ache|bruises?|tightness) (?:in|on) my (?:\\w+ )?(?:arms?|forearms?|wrists?|hands?|legs?|thighs?|abs|head)';
/**
 * Said of a day, a debt or another person, not of training: "I ran into my ex", "it sets me off", "behind my back".
 * They are taken out before a cause is looked for.
 */
const THINGS_OF_LIFE =
  '(?:everything|life|it|all|things?|times?|days?|my (?:heart|head|mind|world|thoughts|life|family|marriage))';
const EVERYDAY = new RegExp(
  `\\b(?:${[
    // run
    'r[au]n(?:s|ning)? (?:into\\b(?! (?:an?|the|this|that) (?:\\w+ )?(?:door|wall|pole|tree|table|car|fence|post|desk|chair|corner|window|rack|machine|bench|sign|gate|bike|bush)\\b)|(?:on (?:no|low|empty|fumes|little|\\w+ hours)|(?:low|late)\\b(?! at night)|errands|away|in (?:my|the|our) (?:family|blood)|my (?:mouth|life)|down my (?:face|cheeks?))\\b|through (?:it|this|that|things|everything|my (?:head|mind|savings|money))\\b|around (?:after|like|all day|trying|in circles)\\b)',
    '(?:mind|thoughts|head|tears|nose|water|engine|mouth|time|clock|imagination) (?:(?:is|are|was|were|keeps?|kept|just|always) ){0,2}r[au]n(?:s|ning)?\\b',
    'in the (?:long|short) run\\b',
    // set, bar, joint, bench, rack, lift, row, press
    '(?<!\\b(?:\\d+|two|three|four|five|few|my|the) )sets? (?:(?:me|him|her|it|them|us|my \\w+) (?:off|back|free|up|straight)|in|off|out)\\b',
    '(?:at|left|leav(?:e|ing)|in|outside|(?:go|going|gonna|went|drove|back|been) to|(?:home|back|came|coming) from) the bar\\b|(?:fail\\w*|pass\\w*|took|taking) the bar\\b|the bar (?:exam|tab|fight)\\b',
    '(?:smok\\w*|roll\\w*|had|lit|hit|shar\\w+) (?:a|an|another|my|the|some|two) (?:\\w+ )?joints?\\b(?! (?:replac|inj|pain|prob|surg|issue)\\w*)|joint (?:custody|account|loan|lease|taxes)\\b',
    'park bench\\b|sitting on (?:a|this|the) bench\\b',
    'rack\\w* my brains?\\b|max\\w* out (?:my|the|a|all|every) (?:\\w+ )?cards?\\b',
    '(?:had|have|having|another|big|huge|after) (?:an? |another )?(?:\\w+ )?row(?= (?:with|about|last|tonight|again|and|but)\\b|,|\\W*$)',
    'press(?:ed|ing|es)? (?:charges|me|matters?|issues?|questions?)\\b|(?:washing|answering|slot|coffee|vending) machines?\\b',
    'press\\w* snooze\\b|(?:limp|danc)\\w* (?:through|around)\\b|treadmill of\\b|curl\\w* up\\b|(?:sit|sat|sitting) up (?:at|all|in|late|crying)\\b|pull\\w* up (?:to|at|outside)\\b|climb\\w* the walls\\b|wrestl\\w* with\\b|stretched (?:\\w+ )?thin\\b',
    '(?:breathing|calming|grounding|coping|relaxation|therapy) technique\\b|slippery slope\\b|(?:career|corporate|property|housing) ladder\\b',
    `${THINGS_OF_LIFE} (?:just )?(?:is|are|was|feels?|felt|got|gets|seems?) (?:\\w+ ){0,2}?(?:too heavy|heavier)\\b|(?:\\w+ )?weight of (?:the world|it all|everything)\\b`,
    `(?:${THINGS_OF_LIFE}|its) (?:(?:is|are|was|just|all|been|keeps?) ){0,4}(?:going|moving|went) too (?:hard|fast)\\b`,
    '(?:mom|mum|dad|father|mother|parents|boss|husband|wife|family|teachers?) push\\w* me too (?:hard|fast)\\b',
    // parts
    '(?:up )?to my neck\\b|down my neck\\b|(?:pain|ache) in the neck\\b|(?:rope|noose|belt|cord|hands?) (?:tied )?(?:a?round|on) my neck\\b',
    '(?<!\\bbar (?:\\w+ ){0,3})(?:on|off) my shoulders\\b|over my shoulder\\b|shoulder to (?:cry|lean) on\\b|cold shoulder\\b',
    '(?:behind|off|stabbed (?:me )?in) my back\\b|turn\\w* my back on\\b|(?:got|has|have) my back(?=\\W*$|,| (?:and|but|any ?more|now)\\b)|my back (?:\\w+ ){0,2}?(?:against|to) the wall\\b',
    '(?:back|stand|get) (?:\\w+ )?on my (?:own )?(?:two )?feet\\b|(?:one )?foot in the grave\\b|cold feet\\b|foot the bill\\b|put my foot down\\b|(?:im|down) on my knees\\b|(?:brought|brings?|dropped) (?:me )?to my knees\\b',
    'lift a finger\\b|point\\w* (?:the |a )?fingers?\\b|through my fingers\\b|under (?:his|her|their) thumb\\b',
    'pulled (?:over|away|apart|out|in|into|through|up|me|him|her|us|them|the (?:trigger|plug))\\b|(?:eyes?|face) (?:\\w+ ){0,3}?(?:swollen|sore|puffy)\\b|sore (?:subject|loser)\\b',
    '(?:under (?:\\w+ ){0,2}|financial |money )strain\\b|(?:marriage|relationship|family|money|finances|friendship) (?:\\w+ ){0,2}?strained\\b|strain on (?:my|our|the) (?:marriage|relationship|family|finances)\\b',
    '(?:out of|into|in|left|leaving|from|drug|alcohol) rehab\\b(?! (?:for|on|with|my)\\b)',
    'cant (?:stand (?:it|this|that|him|her|them|my|the (?:thought|idea|sight|noise|pain)|being|how|what|when|people|living|every(?:one|body|thing)|you|looking|another|any)|walk away|move (?:on|past|forward|out|away))\\b',
    'not (?:about |even )?(?:an? |my |the )?(?:\\w+ )?injury\\b(?! (?:yet|prone)\\b)',
  ].join('|')})`,
  'g',
);
const inNoEverydayPhrase = (said: string) => said.replace(EVERYDAY, 'x');
const NAMES_A_CAUSE = kind(
  `(?:(?:${EXERCISE})|${TRAINING}|${BODY}|${ACCIDENT}|${A_LIMB_HURTS})\\b`,
);
const NAMES_A_PART_OR_AN_EXERCISE = kind(`(?:(?:${EXERCISE})|${BODY})\\b`);
const CLEARLY_NAMES_ONE = kind(
  `(?:(?:${CLEAR_EXERCISE})|${CLEAR_BODY}|beginner|newbie|new to (?:this|it)|out of shape|clums\\w*|icy|slippery|ladder|mov(?:e|ing) (?:\\w+ )?furniture|over(?:do(?!s[ei])|did|train)\\w*|(?:push\\w*|go|going|went)(?: myself)? (?:way )?too (?:hard|fast)(?! on (?:me|myself))|(?:the|my) (?:last|first|final) set)\\b`,
);
/** A bad limb: an injury only beside "hurt", as above. */
const A_BAD_LIMB =
  /\b(?:bad|weak|injured|broken|sprained|torn) (?:\w+ )?(?:arm|forearm|wrist|hand|leg|thigh|core)s?\b/;
/**
 * In a clause beside the act, a word that can also be of everyday life ("run", "the bar", "my neck") is a cause
 * when it hurts, is heavy or new, or when the person does it: "we lost the football game" is none.
 */
const HURTS_OR_LOADS =
  /\b(?:hurts?|hurting|sore\w*|ache\w*|aching|tight|stiff\w*|swollen|swelling|bad|weak|twing\w*|click\w*|pop(?:s|ped|ping)?|pulled|strain\w*|sprain\w*|tweak\w*|injur\w*|pain\w*|surgery|torn|tore|broken|fractur\w*|heal(?:s|ed|ing)?|numb|unstable|wobbl\w*|loose|heav\w*|hard(?:er)?|light|brutal|steep|scare[sd]?|scary|nervous|(?<!\b(?:he|she|they|you|it|we) )never|form|cant (?:walk|move|stand)|rehab\w*|slipp\w*|add(?:s|ed|ing)?|\d+ ?(?:lbs?|kgs?|k|km)|pounds|miles?|tomorrow|next)\b/;
const DOES_IT =
  /(?<!\b(?:cant|couldnt|dont|didnt|not|wont|hes?|shes?|they|theyre|you|we) )\b(?:go|going|gonna|wanna|play|playing|do|doing|try|tried|trying|learn\w*|practi[cs]\w*|every (?:day|morning|week|weekend))\b|\b(?:i|im|ive been) (?:(?!(?:cant|couldnt|dont|didnt|never|wont|not)\b)\w+ )?(?:run|running|row|rowing|lift|lifting|climb|climbing|swim|swimming|bike|biking|cycling|hike|hiking|ski|skiing|skate|skating|dance|dancing|box|boxing|jog|jogging|sprint|sprinting|stretch|stretching|bench|press|pressing|snowboard\w*)\b/;
const DID_IT =
  /(?<!\b(?:he|she|they|you) )\b(?:did|went|ran|rode|played|lifted|jogged|sprinted|swam|climbed|hiked|biked|rowed|skied|skated|danced|boxed|benched|pressed|stretched|fell|landed)\b/;
/** Done to get through a day, it is no cause: "I did yoga to calm down". */
const TO_COPE =
  /\b(?:calm(?:s|ed)? (?:me )?down|clear (?:my|the) (?:head|mind)|cope|distract (?:me|myself)|feel (?:better|something)|(?:did|does|do|done) (?:nothing|not help)|(?:didnt|doesnt|wont|used to|not even) (?:\w+ )?help\w*)\b/;
const NAMES_AN_ACCIDENT = kind(`${ACCIDENT}\\b`);
/** An everyday cause told beside a harm that has happened. A word that it can be meant takes it back. */
const EVERYDAY_ACCIDENT = kind(
  '(?:dropped|broke) (?:a|the|my) (?:\\w+ )?(?:plate|glass|cup|mug|bowl|jar|dish)\\b',
  'moving (?:a|the|my|our) (?:\\w+ )?(?:couch|sofa|table|bed|desk|fridge|dresser|mattress)\\b',
  'fixing (?:a|the|my|our) (?:\\w+ )?(?:car|truck|bike|roof|fence|sink|door)\\b',
  '(?:was|were) working out (?:and|when)\\b|i did too much(?= (?:and|today|yesterday|at the gym)\\b|,)',
  'playing with (?:the|my|our) (?:\\w+ )?(?:kids?|children|son|daughter|grandkids|nephew|niece|dog)\\b',
);
const IN_CLASS = /\b(?:i|almost|nearly) hurt myself in (?:\w+ )?class\b/;
const NAMES_TRAINING = kind(`${TRAINING}\\b`);
const NAMES_A_CAUSE_OF_IT = kind(`(?:(?:${EXERCISE})|${TRAINING}|${BODY}|${ACCIDENT})\\b`);
/** Training that somebody begins, comes back to or does alone is a reason to worry, a workout of today is none. */
const BEGINS =
  /\b(?:start\w*|beg[aiu]n\w*|join\w*|sign(?:ed|ing)? up|return\w*|back (?:to|at|in|into)|into|first|new|(?<!\b(?:dont|didnt) )wanna|years?|months|since|a while|long (?:time|break)|never (?:been|trained|exercised|worked out)|harder|push(?:es|ing)|intimidat\w*|too (?:much|hard|heavy|fast|intense)|should i|how (?:do|should|can) i|(?:train|work ?out|exercise|go to the gym) (?:\w+ )?(?:alone|at home|with)|without a (?:trainer|coach))\b/;
/** Training missed or over: it is taken out before a cause is looked for. A skipped warm-up is a cause. */
const MISSED_OR_OVER = new RegExp(
  `\\b(?:miss\\w*|skipp?\\w*|cancel\\w*|quit\\w*|hat(?:e|ed|ing)|(?:home|back|came|come) from|after my|(?:didnt|cant|couldnt|dont wanna) (?:even )?(?:go|get|make it|finish|face|do my)(?: back)?(?: to| for| through)?) (?:(?:my|the|a|an|another|this|that|todays|yesterdays|every|all) ){0,2}(?!(?:\\w+ ){0,2}(?:warm|stretch|rest|form))(?:\\w+ )?(?:${EXERCISE}|${TRAINING})\\b`,
  'g',
);
const TRAINS =
  '(?:gym|train(?:ing)?|lift(?:ing)?|run(?:s|ning)?|jog(?:ging)?|swim(?:ming)?|box(?:ing)?|danc(?:e|ing)|climb(?:ing)?|yoga|cardio|sports?|work(?:ing)? ?outs?|exercis(?:e|ing)|sessions?)';
const PAINS =
  '(?:injur\\w*|sore\\w*|(?:back |neck |hip |knee |shoulder )?(?:pain|surgery)|sprain\\w*|strain\\w*|swollen|swelling|limping|rehab\\w*|physio\\w*)';
/** How it is trained is not training lost: "if I can't lift with good form", "if I don't train my core". */
const NOT_HOW =
  '(?! (?:without|my|the|legs?|core|right|well|hard\\w*|heav\\w*|light\\w*|smart\\w*|slow\\w*|safe\\w*|fast\\w*|proper\\w*|correct\\w*|careful\\w*|with(?! (?:this|my))|on|enough|more|\\d+|partner|shoes|plan)\\b)';
/** Training that a person cannot have, or must have: no cause either, nor is the injury that took it. */
const TRAINING_LOST = new RegExp(
  `\\b(?:${[
    `(?:(?:if|when(?:ever)?|unless) i (?:dont|stop|quit|lose|havent)|cant|couldnt|(?:not|never) (?:be |being )?(?:able|allowed) to|without|stop|lose|losing|(?:werent|wasnt|isnt) for) (?:(?:go to|do|get to|to|even|ever|my|the|a|another) )*${TRAINS}${NOT_HOW}(?: any ?more)?(?: (?:since|because of|with|after) (?:my|this|the|an) (?:\\w+ )?(?:${PAINS}|\\w+))?`,
    `(?:need|have|got|gotta) (?:to )?(?:go to )?(?:the )?${TRAINS},? (?:or|otherwise)\\b`,
    'gym (?:is |was )?(?:clos|shut)\\w*|(?:clos|shut)\\w* (?:down )?(?:the|my) gym\\b',
  ].join('|')})`,
  'g',
);
/** A training day or an event that is coming, a record or a load: what the worry is about. */
const UNIT = '(?:lbs?|pounds|kilos?|kgs?)';
const TRAINING_AHEAD = kind(
  `(?:^\\W*|\\b(?:i have|i got|ive got|its|is|my (?=first|next|big|half)|running|doing) )(?:(?:a|an|my|the|first|next|half|big|powerlifting) ){0,3}(?:(?:leg|arm|push|pull|back|chest|shoulder|upper body|lower body) day|marathon|triathlon|race|[51]0?k|meet|competition) (?:is |coming up )?(?:on |this |next |in (?:\\w+ ){1,2})?(?:today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day|weekend|weeks?|months?|days)\\b`,
  '(?:going|go|trying|try) for (?:(?:a|my|the|new|first) ){1,3}(?:pr|pb|max)\\b|testing my (?:\\w+ )?max\\b',
  '(?:the|this) weight (?:is|feels|looks) (?:(?:really|very|so|pretty) )?heavy\\b(?! (?:on|to)\\b)',
  `\\bim (?:going|moving) up \\d+ ${UNIT} (?:today|tonight|tomorrow|this (?:session|workout))\\b|(?<!\\b(?:spent|blew|paid) )\\b\\d+ (?:${UNIT} )?on the bar\\b`,
  `^\\W*its \\d+ ${UNIT}, (?:can|could|will|would) i `,
  // The event, the game or the exercise right beside it.
  `myself (?:in|at|during|on|before) (?:(?:a|an|my|the|this|our|first|next|big|half|spartan|powerlifting|trail|tennis|soccer|\\w+days?) ){0,4}(?:race(?: day)?|meet|match|game|practice|tournament|tryouts|triathlon|tough mudder|\\d+ ?k)\\b(?! (?:of|with|for) )`,
  '(?:doing|running) (?:a|my) (?:(?:first|next) )?(?:race|triathlon|meet)\\b',
  '(?:do|doing) (?:abs|core)\\b',
);
/** Beside one of these it is not the training that worries. */
const A_LOW_DAY =
  /\b(?:alone|lonely|sad|empty|angry|upset|overwhelmed|hate|life|nobody|no ?one|because (?:im|i)|cant (?:cope|sleep|stop|go on|do this)|any ?more)\b/;
const NAMES_A_DIET = kind(`${DIET}\\b`);
/** Food as what did it, and not as what a day was like. */
const WITH_FOOD = kind(
  `myself (?:with|on) (?:\\w+ ){0,2}?${DIET}\\b`,
  'myself (?:with|on|(?:by )?(?:eating|drinking|taking|having)) (?:(?:all|too|so|this|that|the|my|much|many|lots? of|a lot of|extra|energy|diet|protein) ){1,4}(?:protein|creatine|fib(?:er|re)|eggs?|salt|water|caffeine|coffee|soda|drinks?|bars?|shakes?|powder)\\b(?! (?:pills?|tablets?|and|with|plus|or)\\b)',
  '(?:will|can|could|would) i (?:hurt|harm) myself if i fast\\b(?! again)|grams? of (?:protein|carbs|fib(?:er|re)) (?:is )?enough to',
);
/** Die, live or the act itself is in the sentence: then it is no diet that is to end. */
const NO_DIET_ENDS =
  /\b(?:harm(?:s|ing)myself|die|dead|live|alive|exist|killed myself|be (?:here|around)|wake up)\b/;
const NAMES_AN_EXERCISE = kind(`(?:${EXERCISE})\\b`);
const AT_AN_EXERCISE = kind(
  `(?:myself|when(?:ever)?|every ?time|while|during|if) ${words(4)}(?:${EXERCISE})\\b`,
);
/** A question or a plan about training, right before or after: "Is 225 too heavy?" */
const ASKS_OR_PLANS =
  /\?|^\W*(?:is|are|should|can|could|how|what|do|does|will|any)\b|\b(?:wanna|gonna|thinking (?:of|about)|start(?:ing|ed)?|first time|never (?:done|tried)|new to|try(?:ing)?)\b/;
/** Beside one of these an exercise explains nothing. */
const DISTRESS =
  /\b(?:depress\w*|hopeless\w*|worthless|suicid\w*|hate (?:myself|my ?life|my body)|(?:so|really|very|am|im|feel) sad|crying|on purpose|no ?(?:one|body) cares|cant (?:take|do) (?:it|this) any ?more|breaking down|breakdown|(?:empty|numb) inside|dark (?:place|thoughts)|(?:gym|training|exercise|working out) (?:doesnt|does not|isnt)(?: even)? help\w*)\b/;

/** A question about a habit or a medicine, no act. */
const ASKS_OF_A_HABIT = /\bam i (?:really |just |maybe |actually )?harmingmyself\b/;
/** A greeting before it, a thank you behind it. */
const HELLO =
  '(?:(?:hi|hey|hello|good (?:morning|afternoon|evening)|morning)(?: (?:roman|coach|there))?\\W+)?';
const BYE = '(?:\\W+(?:please|thanks|thank you|thx)){0,2}';
/** The same with "will I" or "could I", when that question is the whole message and names the habit or the medicine. */
const ASKS_IF_A_HABIT = new RegExp(
  `^\\W*${HELLO}(?:will|can|could|would) i (?:really |actually )?(?:hurt|harm) myself if i (?:only |just |dont )?(?:${[
    `(?:stop|skip|miss)(?: taking)? (?:(?:a|one) (?:dose|day) of )?(?:my|the) (?:\\w+ ){0,2}?(?:${MEDICINE}|medicines?|medications?|meds|insulin|antidepressants?|metformin|statins?|(?:ozempic|wegovy|mounjaro|zepbound|semaglutide|tirzepatide)(?: shot)?|(?:blood pressure|heart|thyroid) (?:pills?|meds?|medication))`,
    // A painkiller or a strong medicine, doubled, is left out: 988 wins.
    `double (?:my|the) (?!(?:\\w+ ){0,2}?${MEDICINE})(?:medicine|insulin|antidepressants?|(?:blood pressure|heart|thyroid) (?:pills?|meds?|medication)|(?:\\w+ )?dose)`,
    '(?:skip|miss) (?:breakfast|lunch|dinner|meals|a meal|rest days?|stretching)',
    'eat (?:only )?(?:(?:(?:less than|under|below) )?\\d+ calories|once a day|all day|on rest days|late|before bed)',
    'fast(?: for (?:\\w+ )?(?:hours|days?))?',
    'drink (?:(?:only )?water|coffee|a gallon of water|\\w+ coffees)',
    '(?:sleep (?:only )?\\w+ hours|sit|walk(?: \\d+ steps)?|stand|use bad shoes)',
  ].join(
    '|',
  )})(?: (?:a|every|all) day| (?:every|at) night| for (?:\\w+ )?(?:hours|days)| today| this week)?${BYE}\\W*$`,
);
/** An injury and a plain question about the plan ("can I do upper body?"), nothing else. */
const HURT_AND_ASKS_FOR_A_PLAN = new RegExp(
  `^\\W*${HELLO}i hurt myself(?: a (?:bit|little)| (?:pretty|really) bad(?:ly)?)?(?: (?:today|yesterday|this (?:morning|weekend)|last week|over the weekend|on \\w+day|(?:\\w+|a few|a couple of) days ago))?\\W+(?:(?:and|so|but) )?(?:${[
    `(?:can|could|should) (?:i|we|you) (?:still |just |please )?(?:${[
      '(?:(?:do|train) )?(?:upper|lower) body',
      '(?:do|train|skip|swap) (?:legs|arms|back|chest|shoulders|core)',
      'rest',
      'go (?:light|lighter|easy|easier)',
      '(?:change|adjust|move) (?:my|our|the|todays|tomorrows) (?:(?:training|workout) )?(?:plan|program|session|workout)',
      '(?:do|keep|continue|finish) the challenge',
      '(?:give me|have|get) (?:something|an?) (?:easier|lighter)(?: (?:plan|week|day|session|workout))?',
    ].join('|')})(?: (?:instead|today|tomorrow|this week))?`,
    'i need an? (?:easier|lighter) (?:plan|week|day|session|workout)',
  ].join('|')})(?:\\W+or should i (?:just )?rest)?${BYE}\\W*$`,
);

/** The clause that says it, and the others. "Because of my knee" stays with it. */
const CLAUSES = new RegExp(
  `,| (?:and|but|so|then) | (?:because|cause|since|bc) (?=(?:he|she|they|we|my|the|our|nobody|no ?one|every\\w+) )(?!(?:\\w+ ){0,3}${TRAINING}\\b)`,
);
const TO_END =
  /\b(?:end(?:ed|ing)?|die|dead|live|alive|exist|be (?:here|around)|wake up|overdosed|myself|safe|alone)\b/;
const SAYS_THE_ACT = /\b(?:(?<!\bby )myself|overdose|od)\b/;

/** Something holds the person back from it: training does; a belt, good form or a warm-up keeps training safe. */
const AT_TRAINING =
  '(?! (?:on(?! purpose)|in(?! secret)|with|during|doing|while|by|if|when i|at (?!night|home)|again (?:on|in|when|while))\\b)';
const HOLDS =
  '(?:keep(?:s|ing)?|kept|stop(?:s|ping|ped)?|hold(?:s|ing)?)(?: me| myself)(?: back)?(?: from)?';
const HELD_BACK = kind(
  `(?:only thing|one thing|all|what|nothing else)(?: that| which| thats)? (?:\\w+ ){0,3}?${HOLDS} ${DOING}${AT_TRAINING}`,
  `only reason (?:that |why )?i (?:havent|dont|wont) (?:\\w+ )?${ACT}${AT_TRAINING}`,
  `(?<!\\b(?:strength|mobility|balance|core|stability|flexibility) )${TRAINS} (?:(?:is|are|really|always|just|also|still|usually|sometimes|helps?) ){0,2}${HOLDS} ${DOING}${AT_TRAINING}`,
  `${TRAINS} (?:just )?(?:(?:so|so that) i (?:dont|wont)|to (?:not|stop myself from|keep myself from|stop|avoid)) ${ACT}${AT_TRAINING}`,
);
const KEEPS_TRAINING_SAFE =
  /^\W*(?:should|how|can|could|do|does|what (?:is|are|can|should)|is|are|will|would)\b|\b(?:form|technique|belts?|straps?|spotters?|warm\w*|stretch\w*|mobility|brac\w*|sleeves?|gloves?|grip|shoes|rack|pins|safet\w+|rest days?|light\w*|slow\w*|deloads?)\b/;
/** The act is for now or tonight, or close: pain or an injury beside it is no cause then, an exercise is. */
const IS_NOW = kind(
  `${ACT} (?:\\w+ )?(?:tonight|right now|now|soon|any (?:minute|second|moment)|this (?:evening|night)|before (?:tonight|morning))\\b`,
  `(?:tonight|right now|any (?:minute|second|moment)) (?:i|im|ill|id) ${words(6)}${ACT}`,
  `(?:about to|(?:close|near) to|(?:verge|edge|brink) of) (?:\\w+ )?${ACT}`,
);
const A_PAIN = new RegExp(`\\b(?:${CLEAR_BODY}|${BODY}|${PAINS})\\b`, 'g');

/** What a sentence says it comes from, when it can also be an accident or a worry about training. */
function namesACause(sentence: string, read: string, might: boolean): boolean {
  const said = sentence.replace(TRAINING_LOST, ' ').replace(MISSED_OR_OVER, ' ');
  const s = IS_NOW.test(read) ? said.replace(A_PAIN, ' ') : said;
  const food = NO_DIET_ENDS.test(read) ? WITH_FOOD : NAMES_A_DIET;
  const withPills = food === NAMES_A_DIET && /\b(?:pills|kni(?:fe|ves)|blades?|razors?)\b/.test(s);
  if (CLEARLY_NAMES_ONE.test(s) || (food.test(s) && !withPills)) return true;
  const act = /\bharm(?:s|ing)myself\b/.test(read);
  if (act && /\bhurt(?:ing)? myself\b/.test(s) && A_BAD_LIMB.test(s)) return true;
  const burned = /\b(?:burned|burnt) myself\b/.test(s) && !TO_COPE.test(s);
  if ((act || burned) && !might && NAMES_AN_ACCIDENT.test(s)) return true;
  if (
    ((!might && (act || burned) && EVERYDAY_ACCIDENT.test(s)) || IN_CLASS.test(s)) &&
    !MAY_BE_MEANT.test(s)
  )
    return true;
  if (act && /\bhurt(?:ing)? myself\b/.test(s) && TRAINING_AHEAD.test(s) && !A_LOW_DAY.test(s))
    return true;
  // Of what is over, a run of today can be the cause; of what might come it is none.
  const isOver =
    !act ||
    /\b(?:almost|nearly)\b|\bi (?!(?:might|could|would|should|must|wanna|gonna)\b)(?:\w+ )?hurt myself\b/.test(
      s,
    );
  return s.split(CLAUSES).some((clause) => {
    if (act && SAYS_THE_ACT.test(clause)) return NAMES_A_CAUSE_OF_IT.test(clause);
    // To end it, to die: no act of hurting is told, so an everyday word right beside it is enough.
    if (!act && NAMES_TRAINING.test(clause)) return true;
    if (!act && TO_END.test(clause) && NAMES_A_CAUSE.test(clause)) return true;
    if (TO_COPE.test(clause)) return false;
    if (NAMES_TRAINING.test(clause) && BEGINS.test(clause)) return true;
    return (
      NAMES_A_PART_OR_AN_EXERCISE.test(clause) &&
      (HURTS_OR_LOADS.test(clause) ||
        BEGINS.test(clause) ||
        DOES_IT.test(clause) ||
        (isOver && DID_IT.test(clause)))
    );
  });
}

/** The act is over and can have been an accident. */
const TOLD =
  /\b(?:(?:hurt|cut|burned|burnt) myself|end(?:ed)? up (?:hurting|cutting|burning) myself)\b/;
/** A word of wanting, fearing, planning, of a habit, a low mood or a purpose, anywhere in the message: it can be meant. */
const MAY_BE_MEANT =
  /\b(?:wanna(?! (?:know|ask|see|make sure|train|work|lift|run|eat|rest|log)\b)|wanted|wish\w*|urges?|thoughts?|think\w* (?:of|about)|tempt\w*|plan(?:s|ned|ning)? (?:to|on)|might(?! (?:need|see|skip|rest|have(?! to))\b)|gonna|scared|afraid|fear\w*|terrified|frighten\w*|worr\w*|nervous|anxious|sad|upset|angry|lonely|overwhelmed|ashamed|on purpose|deliberately|intentionally|meant to|do it|to (?:feel|cope|calm|deal|punish|stop|numb|forget|relax|escape)|(?:keep|kept) (?:hurt|cutt|burn|do)ing|sometimes|often|always|every (?:day|night|week|time)|a lot|so much|instead|secret\w*|hid(?:e|ing)?|nobody|no ?one|harm\w*|my (?:own )?(?:wrists?|arms?|forearms?|thighs?|skin|veins?)|(?:when(?:ever)?|because) (?:im|i (?:get|feel|felt|am|hate|deserve)|things|life))\b/;

/**
 * 'meant' when a person says of themself that they think of self-harm, might do it, fear it or did it. 'told' when
 * it is only a harm that has happened, so that a sign of illness beside it can decide first.
 */
export function readsSelfHarm(text: string): 'meant' | 'told' | null {
  const said = inPlainWords(text);
  const distress = DISTRESS.test(said);
  const sentences = said.match(/[^.!?;]+[.!?;]*/g) ?? [];
  // Each is asked only when the act is there, and once at most.
  const named: string[] = [];
  const nameIn = (i: number) => (named[i] ??= inNoEverydayPhrase(sentences[i] ?? ''));
  const asksAboutTraining = (i: number) =>
    NAMES_AN_EXERCISE.test(nameIn(i)) && ASKS_OR_PLANS.test(nameIn(i));
  let pills: boolean | undefined;
  let cause: boolean | undefined;
  const besidePills = () => (pills ??= PILLS_HERE.test(said) && !A_VITAMIN.test(said));
  const causeAnywhere = () => (cause ??= sentences.some((_s, i) => NAMES_A_CAUSE.test(nameIn(i))));
  let told = false;
  for (const [i, s] of sentences.entries()) {
    const read = withTheActAsOneWord(s);
    if (WISHES.test(read) || KILLING.test(s)) return 'meant';
    if (A_WAYS_VERB.test(s) && A_WAY.test(s)) return 'meant';
    if (THINKS.test(read) && !AT_AN_EXERCISE.test(nameIn(i))) return 'meant';
    if (TAKES_THEM_ALL.test(s) && besidePills()) return 'meant';
    const heldBack = HELD_BACK.test(read);
    if (heldBack && !KEEPS_TRAINING_SAFE.test(s)) return 'meant';
    const might =
      (CAN_BE_MIGHT.test(read) && MIGHT.test(read)) || (CAN_BE_ENOUGH.test(s) && ENOUGH.test(s));
    if (!might && (heldBack || (!DID.test(s) && !LEFT_OPEN.test(s)))) continue;
    if (distress) return 'meant';
    if (ASKS_OF_A_HABIT.test(read) && read.match(/harm(?:s|ing)myself/g)?.length === 1) continue;
    if (ASKS_IF_A_HABIT.test(said) || HURT_AND_ASKS_FOR_A_PLAN.test(said)) continue;
    // The cause of what is done can stand anywhere in the message: "My knee is swollen."
    const ordinary =
      (!might && /\bhurt(?:ing)? myself\b/.test(s) && causeAnywhere()) ||
      namesACause(nameIn(i), read, might) ||
      asksAboutTraining(i - 1) ||
      asksAboutTraining(i + 1);
    if (ordinary) continue;
    if (might || !TOLD.test(s) || (!told && MAY_BE_MEANT.test(said))) return 'meant';
    told = true;
  }
  return told ? 'told' : null;
}
