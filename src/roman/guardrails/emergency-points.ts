/**
 * ROMAN-EMERGENCY-2-BE: more ways a person writes that something is badly wrong,
 * or that they do not want to live. It only adds: safety-router.ts asks here when
 * the shared lists (src/ai/ai-crisis-router.ts) and everyday-emergency.ts gave
 * neither the 911 nor the 988 reply, first for 988, then for 911, and only in
 * Roman's own chat. In doubt nothing is said here and the model answers.
 *
 * The 911 reply has one rule made of parts. A sign is a place in the body and
 * what is felt there. A plain sign counts two, an unsure one counts one. One more
 * comes with something that goes with it (dizzy, a cold sweat, into the arm), one
 * more when it does not go away, is sudden or awful, or is there now. A told cause
 * (training, coffee, a cough, a laugh) takes one off, and then "now" adds nothing. Two
 * is the 911 reply. What explains a sign away stands with that sign and with no
 * other: a dentist with the mouth, a drink with the speech.
 */

/** The two halves of a sign, whichever comes first, close together in one sentence. */
const near = (place: string, felt: string) =>
  `\\b(?:${place})\\b[^.!?;]{0,40}?\\b(?:${felt})\\b|\\b(?:${felt})\\b[^.!?;]{0,40}?\\b(?:${place})\\b`;
/** A thing worn, held or lying on the chest, only as what does it: "from my bra", "the dog sleeps on". */
const by = (thing: string) =>
  `(?:from|of|with|by|in|under|wearing|holding|carrying) (?:\\w+ ){0,3}(?:${thing})|(?:${thing}) (?:\\w+ ){0,3}(?:puts?|lies|lay|lying|sits?|slee\\w+|slept|naps?|digs?|press\\w*|crush\\w*|squeez\\w*|feels?|on|against|around|across)`;
const NOT =
  "(?:won'?t|will not|can'?t|cannot|can not|couldn'?t|doesn'?t|don'?t|isn'?t|not|stopped|hasn'?t|unable to|not able to)";
const WHOSE = "(?:my|his|her|their|the|\\w+'?s)";
const HALF = `(?:half|one (?:side|half)|(?:whole )?(?:left|right|other) (?:side|half))(?: of)?(?: ${WHOSE})?`;
const FACE = '(?:face|mouth|smile|lips?|tongue|eyelid|cheek)';
const DEAD = `numb(?:ness)?|lost (?:all )?(?:the )?(?:feeling|sensation|strength|control)|asleep|no (?:feeling|sensation|strength|control)|dead|limp|frozen|like lead|hanging|paraly[sz]ed|(?:went|got|gone|going|goes) (?:\\w+ )?(?:weak|heavy)|gave (?:out|way)|dropped|jerking|${NOT} (?:move|moving|work|working|grip|feel|lift|raise|respond\\w*|listen|hold me|do what|pick|smile|close|raise)|(?:didn'?t|did not) (?:move|work)`;
const DROOPS =
  'droop\\w*|slid(?:es|ing)?|melting|slack|sagging|drop(?:s|ped|ping)?|falling|lopsided|crooked|uneven|hang(?:s|ing) down';
const CHEST =
  '(?<!off (?:my|the) )(?:chest(?! (?:press\\w*|day|muscles?|pass|strap|work\\w*|exercises?|fl(?:y|ies)))|breast ?bone|sternum|(?<!under (?:my |the )?(?:right |left )?)ribs|rib ?cage)';
/** A pressure on the chest. Heartburn explains a burn, never one of these. */
const ON_IT =
  'pressure|weight|crush\\w+|heav\\w+|squeez\\w+|sitting on|elephant|brick\\w*|tight\\w*';
const DIZZY =
  'faint\\w*|light ?headed|dizz(?:y|iness)|pass(?:ed|ing)? out|black(?:ed|ing)? out|(?:going|getting|went|goes) (?:dark|black|gr[ae]y)';
const ARM = near(
  `(?:${WHOSE}|one) (?:left |right )?(?:arms?|legs?|hands?)`,
  `${DEAD}|weak|heavy|tingl\\w+`,
);
const ONE_SIDE = near(
  '(?:one|(?:my|his|her) (?:left|right)) side|(?:left|right) arm and (?:(?:my|left|right) ){0,2}leg',
  'weak|heavy|numb',
);
const PERIOD =
  "periods?|cycle|cramps|time of the month|menstru\\w*|postpartum|spotting|pads?|tampons?|iud|day (?:one|two|three|\\d)|(?<!i'?m |am |is )flow";
/** The same told without the word, but never beside a wound. */
const MONTHLY =
  "(?<!\\b(?:from|cut|sliced|stab\\w*|surgery|stitches|wound)\\b[^.!?;]{0,60})(?:(?:this|that|every) (?:week|month|time)|day off)|aunt (?:flo\\w*|rose|irma)|shark week|(?:i'?m|i am) [^.!?;]{0,40}\\b(?:can|should) i (?:still |just )?(?:train|lift|work ?out|go to the gym|squat|run|do (?:legs|cardio|hiit)|skip (?:\\w+ )?(?:gym|cardio|hiit|class|training|work ?out|legs?))";
const SPORT =
  'zone|bikes?|biking|rode|ran|runs?|running|rows?|rowing|hik\\w+|walk\\w*|treadmill|cardio|spin|swim\\w*|class|laps?|train\\w*|work ?outs?';
/** Blood that is no wound to fear. */
const NO_WOUND =
  'gums?|floss\\w*|brush\\w*|tooth|dentist|shav\\w+|paper cut|scab|box(?:ing|ed)|blood ?work|orange|tast\\w+ blood|cactus|thorns?|needle|fork|splinter';
const SUDDEN =
  'sudden(?:ly)?|out of (?:nowhere|the blue)|just (?:stopped|went|dropped)|started (?:talking|speaking|saying)|and then|paraly[sz]ed';
const RESTING = `(?:just |only |still )?(?:sitting|lying|laying|resting)(?: (?:here|down|on|in|still))?|watching (?:tv|a movie|netflix)|at rest|doing nothing|(?:haven'?t|not(?: even)?) (?:moved|moving|doing anything)`;
/** What makes a limb go numb by itself. */
const PRESSED =
  '(?:from|after|while|by) (?:the way |my |how )?(?:i )?(?:was )?(?:sitting|lying|laying|sleeping|holding|carrying|leaning|typing|slept|sat)|sle(?:ep|pt|eping) (?:\\w+ )?(?:on|wrong|funny)|fell asleep|ice pack|stiff|like (?:my|the) (?:left|right|other)';
/** Told as what happens each time, not as what happens now. */
const EACH_TIME =
  "(?:when|whenever|every ?time) i(?:'?m)?(?! (?:woke|walk|stand|smile|try|talk|speak|lie|lay|rest|breathe|sit (?:still|down|here)))|guard in";
const CONFUSED = 'confused|not making sense|slur\\w*|garbled|face|speech|words|talking|vision';
const DRANK =
  "(?<!(?:haven'?t|hasn'?t|not|no|didn'?t|never|nothing)[^.!?;]{0,14})(?:(?<!sounds? |sounding )drunk|drinking|drank|drinks?|beers?|wine|vodka|tequila|whiskey|margaritas?|cocktails?)";
const SWOLLEN = 'swollen|swell(?:ing|s|ed)|(?:blow|puff|balloon)(?:ing|n|ed) up';
/** What an allergy starts from: food, a sting, a medicine. */
const A_TRIGGER =
  'ate|eat(?:ing|en)?|stung|sting|bees?|wasps?|hornets?|(?:after|since|from|had|took|taking|new) (?:\\w+ ){0,3}(?:food|breakfast|lunch|dinner|snack|\\w*nuts?|almonds?|cashews?|pistachios?|pecans?|sesame|soy|shrimps?|shellfish|seafood|sushi|fish|eggs?|milk|fruit|strawberr\\w+|shake|bar|shot|dose|pills?|tablets?|meds?|medicines?|medication|\\w*(?:biotics?|cillin|profen)|advil|tylenol|motrin|aleve|naproxen|aspirin|injection|supplement|vaccine)';
const CLOSING =
  "(?:is |are |feels like it'?s? )?(?:clos(?:ing|ed)(?: up)?|swelling|swelled|getting (?:bigger|huge|thick\\w*)|puff(?:ing|ed)(?: up)?|blow(?:ing|n) up)";

interface Sign {
  /** Counts two. */
  plain?: string;
  /** Counts one. */
  unsure?: string;
  /** Has to stand in the same sentence. */
  needs?: string;
  /** What explains it, in the same sentence. */
  but?: string;
  /** An arm or a leg by itself: another arm adds nothing to it. */
  limb?: boolean;
  /** A sore muscle feels like it for days. */
  sore?: boolean;
  /** Training is no reason for it. */
  always?: boolean;
}
const SIGNS: readonly Sign[] = [
  {
    plain: `${near(CHEST, '(?<!under )pressure(?! at| to)|pressing (?:feeling|sensation|pain)|heaviness|crushing|(?:is|being|feels?|getting) crushed|(?:elephant|anvil|bricks?|boulder|rocks?|truck|car|something heavy)(?: \\w+){0,3} (?:on|in|across|against|over)|(?:feels?|felt) like (?:\\w+ ){0,3}(?:elephant|anvil|bricks?|boulder|rocks?|truck)|vi[cs]e|going to (?:explode|burst)|tearing|cav(?:es|ing) in|(?:some\\w+(?:\\Ws)?|who|food) (?:is |keeps )?(?:sitting|standing|stepping|pushing|pressing|squeezing)')}|(?:like |there'?s |there is |feel(?:ing)? |is )(?:a |the |some |this )?(?:\\w+ )?weight (?:\\w+ ){0,4}on (?:my|his|her|their) chest|(?:clutch|hold|grabb)(?:ing|ed) (?:his|her|their) chest|${near('my heart', '(?:squeez|clos|clench|gripp|crush|stopp)ing|wrapped|fist')}`,
    unsure: `${near(CHEST, 'tight\\w*(?! (?:shoulders|back|hips|neck|muscles))|heavy|squeez\\w*|clamp\\w*|clench\\w*|constrict\\w*|clos(?:es|ing)|on fire|hurts?|hurting|pain\\w*|killing|ach(?:es?|ing)|burn(?:s|ing)|stabbing|discomfort|full|flutter\\w*|pounding|like a (?:\\w+ )?(?:band|belt|rope)')}|${near('my heart', 'hurts?|hurting|pain|aches|stabbing')}`,
    but: `${by('bra|seat ?belt|corset|top|vest|straps?|shirt|suit|dress|harness|carrier|backpack|blanket|rack|row|pads?|handles?|machine|elbows|bar(?:bell)?|bab(?:y|ies)|newborn|toddler|dogs?|pup\\w*|cats?|kitt\\w+|compressions?|roller')}|(?<!\\b(?:${ON_IT})\\b[^.!?;]{0,60})(?:heartburn|reflux)(?![^.!?;]{0,60} (?:${ON_IT}))|this week(?:end)?|to (?:win|perform|finish)|when i wear|l(?:ie|ying|ay) on (?:my|the)|work is|mental|emotion\\w*|layoff|breakup|divorce|sit ?ups?|truth|secret|told my|the scale|\\d+ (?:for|x) \\d+`,
    sore: true,
  },
  { unsure: near('arm', 'jaw'), but: 'chew\\w*|steak|gum|tooth|dentist|tennis|box\\w*|curls?' },
  {
    plain:
      near(
        'heart(?: ?beat| rate)?|pulse',
        `(?:rac|pound|skipp|flutter|beat|flip|flop|thump|hammer)\\w*|crazy|all over the place|irregular|${NOT} (?:slow|calm) down|1[5-9]\\d`,
      ) + '|\\b(?:palpitations?)\\b',
    needs: DIZZY,
    but: "stand\\w*|stood|(?:get|gets|getting|got) up|skip\\w* (?:\\w+ )?(?:meals?|breakfast|lunch|dinner)|haven'?t eaten|joy|excited|movie|never again|best (?:\\w+ ){1,3}ever",
    always: true,
  },
  {
    plain: near('heart(?: ?beat| rate)?|pulse', `(?:rac|pound)ing|1[4-9]\\d|${NOT} slow down`),
    needs:
      "just (?:lying|laying|sitting|resting|watching)|all (?:day|night)|at rest(?! day)|doing nothing|haven'?t moved",
    but: SPORT,
  },
  {
    plain: near('heart(?: ?beat| rate)?|pulse', `(?:rac|pound)ing|${NOT} slow down`),
    needs: 'for (?:\\w+ ){1,2}hours?',
    but: SPORT,
  },
  {
    plain: `${near(`${HALF} ${FACE}|${WHOSE} (?:left|right) (?:cheek|eye(?:lid)?|lip|face)`, `${DEAD}|${DROOPS}`)}|${FACE}[^.!?;]{0,30}\\b(?:${DEAD}|${DROOPS})[^.!?;]{0,20} (?:one side|the (?:left|right))|${near('smil\\w+|face|mouth', 'only (?:one side|half|the (?:left|right))[^.!?;]{0,20} (?:mov|work|smil|went|go|lift)\\w*')}|${near(`${WHOSE} ${FACE}`, 'drooping')}|${NOT} close (?:one|my (?:left|right)) eye`,
    unsure: near(`${WHOSE} ${FACE}`, `${DEAD}|${DROOPS}`),
    but: 'dentist|dental|novocaine|numbing|root canal|crown|smiling|fillings?|filler|botox|(?:from|in|after) (?:the |this )?(?:cold|ice|wind|snow)|photos?|pictures?|pounds|weight|spicy|sour|candy|ramen|burn\\w*|hot|soup|no sleep|tired',
    always: true,
  },
  {
    plain: `${near(`${HALF} body|${WHOSE} (?:whole )?(?:left|right) (?:side|half)|(?:arm|leg) (?:and|or) (?:\\w+ )?(?:arm|leg)`, DEAD)}|numb(?:ness)? (?:down|on|in|along) (?:one|(?:the|my|his|her) (?:left|right)) side(?! of my \\w)|${NOT} (?:move|feel) (?:one|my \\w+) side(?! of my (?:neck|back|hip))|${near('whole (?:left|right) side', 'weak|heavy')}`,
    but: `${PRESSED}|than (?:my|the) (?:left|right|other)|as (?:far|much|high|deep) as|long (?:flight|drive|ride)|sore\\w*|doms`,
    limb: true,
  },
  {
    limb: true,
    plain:
      near(
        `${WHOSE} (?:left |right )?(?:arms?|legs?|hands?|fingers|foot|feet)`,
        `${NOT} (?:listen|respond|obey|do what)|just (?:did not|didn'?t|stopped) (?:work|mov)\\w*`,
      ) +
      `|${near(`${WHOSE} (?:left |right )?(?:arms?|legs?|hands?)`, `(?:limp|numb)[^.!?;]{0,12} ${NOT} (?:lift|move|feel) (?:it|them)`)}|${NOT} (?:move|feel) my (?:left|right) (?:arm|leg|hand|foot)(?=\\W*$|,| and| any ?more| at all)|${near('(?:arm and (?:my )?leg|leg and (?:my )?arm) on (?:one|the same|(?:my|the) (?:left|right)) side', 'weak|heavy|numb|tingl\\w*')}|${near('fell|a fall|accident|crash', `${NOT} feel (?:my|his|her) (?:legs?|feet|arms?|toes)`)}`,
  },
  {
    plain: ARM,
    needs: `${CONFUSED}|${NOT} control`,
    but: `sore\\w*|doms|slept|asleep|${PRESSED}`,
    limb: true,
  },
  {
    unsure: `${ARM}|${NOT} (?:hold|grab|pick up) [^.!?;]{0,30} hand`,
    needs: `${SUDDEN}|went (?:\\w+ )?(?:numb|weak|limp|heavy|dead)`,
    but: `sore\\w*|doms|slept|asleep|cold|snow|ice|toilet|cross\\w*|holding|phone|${PRESSED}`,
    limb: true,
  },
  {
    unsure: near(`${WHOSE} (?:left |right )?(?:arm|leg|hand)`, `${NOT} move`),
    needs: 'woke up',
    but: `sore\\w*|doms|slept|asleep|${PRESSED}`,
    limb: true,
  },
  {
    plain: ONE_SIDE,
    needs: `${SUDDEN}|${NOT} walk|speech|slur\\w*|droop\\w*`,
    but: `slept|asleep|${PRESSED}`,
    limb: true,
  },
  {
    // In the morning a day of training explains it too.
    plain: ONE_SIDE,
    needs: 'woke up',
    but: `sore\\w*|doms|from yesterday|(?:after|from) (?:\\w+ ){0,2}(?:planks?|day|work ?out|training|crossfit)|slept|asleep|${PRESSED}`,
    limb: true,
  },
  {
    plain: `${near('speech|words', 'slur\\w*')}|${near('speech', 'garbled|jumbled')}|(?:comes?|came|coming) out (?:\\w+ ){0,2}(?:slurred|garbled|jumbled|mush|gibberish)|(?:am|is|are|\\w+'?m|(?:he|she|dad|mom|husband|wife)'?s|started|keeps?) slurring(?! about| over)|${NOT} (?:speak|talk) (?:properly|clearly|normally|right(?! now))|know what i want to say[^.!?;]{0,20} ${NOT}`,
    unsure: `${near('words|talking|speaking', 'garbled|jumbled|scrambled|gibberish|mush|nonsense')}|words[^.!?;]{0,20}(?:out wrong|${NOT} (?:mak(?:e|ing) sense|come))|${NOT} (?:get|find|form) (?:my |the |any )?words(?! to)|${NOT} (?:understand (?:him|her|them)|get a sentence out)|(?:trouble|difficulty|hard time) (?:getting|finding) (?:my |the |any )?words|${NOT} say (?:my (?:own )?name|a word|anything|words)|${NOT} (?:speak|talk)(?! (?:right now|now|today|long|much|to|about|spanish|english|french))|(?:trouble|difficulty|hard time) (?:speaking|talking)(?! (?:to|about|with))|${NOT} understand (?:what )?(?:people|anyone|any ?body|he|she|they|others?)(?: (?:is|are))? say\\w*|talking (?:funny|weird)|speech (?:is |feels |sounds )?(?:weird|funny|off)|none of it makes sense|mumbling|slurring`,
    but: `${DRANK}|message|caption|journal|video|voice notes?|app|texts?|mic|zoom|siri|screen|karaoke|gel|retainer|night guard|dentist|dental|whitening|strips|on (?:the|a|our) call|signal|smoothie|interview|presentation|meeting|toast|stage|nervous|cheer\\w*|shout\\w*|yell\\w*|screaming|singing|hoarse|so (?:out of breath|winded)|${EACH_TIME}`,
    always: true,
  },
  {
    plain: `${NOT} walk straight|${NOT} (?:keep|find) (?:my|his|her) balance|(?:lost|losing) (?:my|his|her) balance`,
    needs: `(?:am|is|are|i'?m|\\w+'?s|and|so|suddenly) (?:\\w+ )?confused|slur\\w*|face|speech|sudden(?:ly)? (?:\\w+ )?${NOT}`,
  },
  {
    plain: 'sounds? drunk',
    needs:
      "(?:face|smile|mouth|(?:lift|raise|move) (?:\\w+ ){0,2}arms?)|(?:haven'?t|hasn'?t|didn'?t|not|nothing|don'?t|doesn'?t)[^.!?;]{0,20}(?:any|drink|drank|drunk|drop|had)",
  },
  {
    plain: `${NOT} (?:get|find) (?:any |enough )?(?:air|breath|oxygen)|less (?:and less )?air|no air (?:gets?|getting|goes|going|comes?|coming) in|suffocat(?:ing|ed)\\b(?! (?:under|by))|(?:gasping|choking|fighting|struggling) for (?:air|breath)|(?:few|two|three|\\d) words (?:before|at a time|without)[^.!?;]{0,25}breath|(?:am|i'?m|is|keeps?|still|woke up) gasping(?! (?:at|from|after)\\b)|trouble getting (?:\\w+ )?(?:air|a breath)|(?:hardly|barely) (?:\\w+ or )?breath(?:e|ing)|(?:each|every) breath (?:is|feels|takes|hurts)|breathing through a straw|(?:having|have|has) an asthma attack|(?:struggling|fighting) (?:to breathe|for air|for breath)|(?:throat|tongue|airway) (?:is |feels like it'?s? )?(?:clos(?:ing|ed)|(?:swelling|swollen) shut|getting (?:bigger|huge|thick\\w*))|${near('inhaler', `${NOT}|nothing`)}|lips (?:\\w+ ){0,2}blue|(?:am|is|i'?m|\\w+'?s) choking(?! (?:down|up|under))`,
    unsure: `panting|no air(?! (?:con\\w*|in (?:my|the) (?:tires?|gym)))|breathing (?:\\w+ )?fast|drowning|hard(?:er)? (?:for me )?(?:to breathe|time breathing)|breathing[^.!?;]{0,20}(?:worse|harder|shallow|weird)|wheez\\w+|${NOT} (?:\\w+ )?(?:catch my breath|breathe|(?:get|take) a (?:full|deep|real) breath)`,
    but: '(?:eat|ate) (?:this|that|so|too) much|jeans|corset|dress|belt|leggings|pants|bra|shirt|waist trainer|masks?|nose|laugh\\w*|smok\\w+|underwater|snorkel|filler|(?:this|my|a) (?:\\w+ )?cold|allerg(?:y|ies)|congest\\w*|stuffy|altitude|studio|humid\\w*|fryer|diet|mantra|nerves|lake|plunge|ocean',
  },
  {
    unsure: '(?:short(?:ness)?|out) of breath|breath is short|breathless|winded',
    needs: `${SUDDEN}|${RESTING}|${DIZZY}|swollen|chest|lips|arms?|heart|pulse|wheez\\w*|${NOT} (?:go(?:ing)? away|calm down|speak|talk|walk|lie|finish|get to|say)|getting worse|worse and worse|since (?:this|last|yesterday)|all day|(?:for|been) (?:\\w+ )?hours?`,
    but: `${EACH_TIME}|smok\\w+|masks?|nose|laugh\\w*|allerg(?:y|ies)|colds?|flu|jumping|balloons|mow\\w*|vacuum\\w*|shovel\\w*|snow|groceries|boxes|helping|danc\\w*|play\\w*|walk(?:s|ed|ing)?|dog|kids`,
  },
  {
    plain: near('tongue|throat', SWOLLEN),
    but: 'glands?|nodes?|swollen tonsils?|tonsils? (?:is |are |look |feel )?(?:swollen|swelling)',
    always: true,
  },
  {
    plain: near('face|lips?', SWOLLEN),
    needs: `${A_TRIGGER}|breath\\w*|wheez\\w*|${NOT} (?:speak|talk|swallow)|hives`,
    but: '(?<!\\b(?:stung|sting|bee|wasp)\\b.{0,60})(?:knee|ankles?|feet|foot)|make myself|every (?:meal|time)|purg\\w*|binge\\w*|too much salt|spar\\w*|punch\\w*|elbow\\w*|ball|dentist|dental|tooth|filler|botox|cry\\w*|cold wind|mosquito',
    always: true,
  },
  {
    unsure: `(?:lips?|face|tongue|throat) (?:${CLOSING}|(?:is |are |got |all )*(?:swollen|huge|puffy)|(?:is |feels )?thick)|${near('throat', 'tight\\w*')}`,
    needs: `breath\\w*|wheez\\w*|chok\\w*|air|clos(?:ing|ed)|shut|tight\\w*|${NOT} (?:speak|talk)|hoarse|woozy|dizzy|lightheaded|faint\\w*`,
    but: 'filler|botox|dentist|dental|tooth|emotional|cry\\w*|bug bite|mosquito|phlegm|mucus|cold|sing\\w*|shout\\w*',
  },
  {
    plain: `(?:got|been|was) (?:stabbed|shot (?:in|by))|stabbed (?:me|him|her|them|myself|himself|herself)(?! in the back)|(?:bleed\\w*|blood) (?:nonstop|non-stop)|(?:chopped|cut|sliced) (?:\\w+ ){1,5}(?:finger|thumb|toe|hand) off|${near('blood|bloody|pink foam', '(?:cough|hack|spit|gush|squirt|spurt|spray|pump|soak|pour)\\w*|spat')}|blood (?:\\w+ ){0,3}(?:from|out of) (?:my|his|her|their|the) (?:mouth|ears?|eyes?)|(?:cough|spit|spat)\\w* up (?:\\w+ ){0,2}(?:pink|red|rusty|foam\\w*)|(?:threw up|throwing up|vomit\\w*|puk\\w*|barf\\w*)\\b[^.!?;]{0,20} (?:(?:there'?s|it'?s|its|(?:was|is) (?:all|full of)) (?:\\w+ )?blood|(?<!no )blood in it|it (?:was|is)(?: all)? bloody)|(?:vomit\\w*|threw up|throwing up|it) [^.!?;]{0,15}looks? like (?:old |ground )?coffee|(?:sliced|cut|gashed|split) (?:\\w+ ){1,3}open [^.!?;]{0,20}(?:pour|gush|spurt|deep|bone|${NOT} (?:stop|close))\\w*|${near('coffee grounds', 'vomit\\w*|threw up|puk\\w*|throw\\w* up')}|${near('bleed\\w*|nosebleed|blood', `${NOT} (?:stop\\w*|slow\\w*|clot\\w*)(?! (?:at|in))`)}|${near('wound|cut', `${NOT} (?:stop bleed\\w*|clot\\w*)|(?:soak|gush|squirt|spurt|spray)\\w*`)}|${near('bleed\\w*|blood', '(?:soak|gush|squirt|spurt|spray)\\w*')}|${NOT} (?:stop|get) (?:the|this|my) (?:blood|bleeding)|losing (?:a lot of|lots of|so much|too much) blood|poop(?:ing|ed) blood|blood (?:just )?keeps (?:coming|flowing|pouring|running)|(?:a lot|lots|so much|too much) (?:of )?blood (?:\\w+ ){0,2}(?:coming|running|pouring)|bleeding through|bleeding from (?:my|his|her|the) (?:head|neck|ears?|eyes?)|${near('bleed\\w*|nosebleed', 'for (?:an|over an|\\w+) (?:hours?|\\d* ?minutes)')}|${near('artery', 'cut|sliced|nicked|hit')}`,
    unsure:
      'still bleeding(?! a (?:bit|little))|blood (?:is )?everywhere|(?:black|tarry) (?:poop|stool)|(?:poop|stool) (?:is|was|looks) (?:black|tarry)|blood (?:\\w+ )?clots|blood in (?:the toilet|my (?:stool|poop|pee|urine|spit))|(?:pee|poop|piss|pass)(?:ed|ing)? blood',
    but: `${NO_WOUND}|${PERIOD}`,
    always: true,
  },
  {
    plain:
      "(?:am|i'?m|is|\\w+'?s|still) bleeding (?:really |so |very |pretty )?(?:bad(?:ly)?|hard|like crazy|everywhere|(?:a lot|heavily|much) (?:from|out of) )",
    unsure: 'bleeding (?:a lot|a ton|like crazy|everywhere|bad(?:ly)?|heav(?:y|ily)|so much)',
    but: `${NO_WOUND}|${PERIOD}|${MONTHLY}|nose|shins?|knees?|blisters?|callus\\w*|pull ?-?ups?`,
    always: true,
  },
  {
    // A period is normal. A pad an hour, or bleeding with dizziness, is not.
    plain: `${near('pads?|tampons?|cup', 'soak\\w*|fill\\w*|(?:go|going|went) through')}|bleed\\w* (?:\\w+ ){0,2}(?:a lot|heav\\w+|bad(?:ly)?|like crazy|so much|through)`,
    needs: `(?:every|each|an|per|one|a) (?:half |\\w+ )?hour|hourly|${DIZZY}|pregnant`,
    always: true,
  },
  {
    plain:
      "(?:is|am|are|i'?m|\\w+'?s) (?:having|in) (?:(?:a|an|another) )?(?:seizures?|fits?|convulsions?)(?! of)|(?:just|think \\w+|today|suddenly) (?:\\w+ )?had (?:a|another) (?:seizure|convulsion)|had what [^.!?;]{0,20}\\ba seizure|had (?:a|another) (?:seizure|convulsion) (?:just now|today|tonight|earlier|this (?:morning|afternoon|evening)|(?:an?|\\w+) (?:minutes?|hours?) ago)|convulsing|(?:going|about) to have (?:a|another) seizure|foam\\w* at the mouth|(?:is|started|keeps) seizing(?! up)|eyes (?:\\w+ )?roll(?:ed|ing) (?:back|up)|went stiff and",
    unsure:
      'had (?:a|another|some (?:kind|sort) of) (?:seizure|fit)(?! (?:of|over|about|when|because))',
    always: true,
  },
  {
    plain: `loss of (?:sight|vision)|(?:lost|losing) (?:(?:my|the|all|half|half my) )?(?:sight|vision)(?! (?:of|for (?!(?:an?|a few|a couple(?: of)?|\\w+) (?:seconds?|minutes?|hours?|moment))))|${NOT} see (?:anything |a thing )?(?:out of|from|with|in|on) (?:my |the )?(?:one|left|right|either) (?:eye|side)|(?:gone|went|going|sudden\\w*) blind|see(?:ing)? double(?! (?:digits?|chins?|the|my|that))|blind in (?:\\w+ ){1,2}eye since (?:this|last|yesterday|today)|${near('eyes?|vision|sight', 'curtain')}|(?:vision|eye|what i see) (?:just |suddenly )?(?:(?:went|is|turned) (?:black|dark|gone)|gone|disappeared|went(?=,|$| in| on))|(?:curtain|shadow|(?:black|dark) (?:spot|patch|hole)) (?:\\w+ ){0,6}(?:eye|vision|sight)|lights? (?:went )?(?:off|out) in (?:my|one) (?:\\w+ )?eye`,
    unsure: `blind spots?|${near('vision|eyesight|everything', 'blurr?y|double|went (?:black|dark|gray|white)')}|see(?:ing)? (?:double|two of)|${NOT} see(?= (?:properly|clearly|right|straight|anything|a thing|at all|sudden\\w*|out)|[^\\w ]|$)`,
    but: 'glasses|contacts?|lens\\w*|sun|steam\\w*|fog\\w*|drops|dilated|mask|board|labels?|reading|mascara|soap|screen|app|photos?|sweat in|tears|power|(?:stand|stood|g[eo]t) up|onions?|shampoo|crying',
  },
  {
    plain:
      '(?<!almost |nearly )(?:hit|hits|banged|cracked|bumped|smacked|slammed|knocked|whacked) (?:in )?(?:my|his|her|their|the) head|(?:hit|punched|kicked|elbowed|knocked) (?:in|on) the head|fell [^.!?;]{0,30} on the head|(?:got|was|been) knocked out|hit by a (?:car|truck|van|bus|scooter)|to (?:my|his|her|their|the) head|head (?:injury|trauma|wound|is bleeding)|(?:fell|landed|dropped|came down) [^.!?;]{0,30}(?:on|onto) (?:my|his|her|their) head',
    needs: `${DIZZY}|(?:throw\\w*|threw) up|vomit\\w*|puk\\w*|confused|sleepy|${NOT} (?:remember|making (?:any )?sense|acting (?:right|normal\\w*|like (?:him|her)self))|forget\\w*|blurr?y|double|bleed\\w*|gash|(?:feel|feeling) sick|nause\\w*|flash\\w*|neck|pupils?|one eye|fluid|knocked out|ringing`,
    always: true,
  },
  {
    plain: `(?:no|${NOT} (?:feel|find) (?:a|his|her|their)) (?:pulse|heart ?beat)|${near('pregnant', 'bleed(?:ing)?|lots? of blood|blood clots?')}|having (?:a|an) (?:really |very )?(?:severe|serious|bad) allergic reaction|${NOT} open (?:his|her|their) eyes|${near('(?:one|left|right)(?: of (?:my|his|her) )? ?pupils?', 'big|bigger|huge|larger|blown|dilated')}|${NOT} (?:remember|know|say) my own name|(?:man|woman|guy|lady|some(?:one|body)|neighbor|coworker|colleague)\\b[^.!?;]{0,12} collapsed|${NOT} know where i am(?=\\W*$|,| right now)|${near('fever', 'stiff neck|neck is (?:so |really )?stiff')}|(?:he|she|they|baby|son|daughter|dad|mom|husband|wife|friend)(?:'?s| is| are)? (?:not breathing [^.!?;]{0,20})?(?:turning|turned|going|went) (?:blue|gr[ae]y|purple)(?! for)|(?:son|daughter|kid|child|toddler|baby|little one|grand(?:son|daughter|child))\\b[^.!?;]{0,12} (?:swallowed|ate|took|got into|drank) (?:\\w+ ){0,4}(?:cleaner|cleaning \\w+|chemicals|battery)|(?:swallowed|drank|drunk) (?:\\w+ ){0,4}(?:poison\\w*|toxic|bleach|detergent|antifreeze|pesticides?|drain cleaner|batter(?:y|ies))(?! tast)`,
    always: true,
  },
  {
    plain:
      'headache|migraine|pain in my head|head (?:\\w+ ){0,3}(?:hurts?|hurting|pounding|killing)',
    needs: `${SUDDEN}|${NOT} (?:move|bend) my neck|${NOT} (?:see|talk|speak)|double|blurr?y|confused|slur\\w*|numb|fever[^.!?;]{0,60} (?:stiff neck|neck (?:is |feels |got )?stiff)|(?:stiff neck|neck (?:is |feels |got )?stiff)[^.!?;]{0,60} fever`,
    but: 'drive|driving|sleep\\w*|slept|pillow|mattress|sit ?ups?|desk|glasses|hung ?over|hangover|wine|drank|drinking|beers?',
  },
  {
    plain:
      'worst (?:headache|head ?pain|migraine|pain in my head)[^.!?;]{0,20} (?:(?:of|in) my life|ever)|thunderclap',
    unsure: `${near('headache|pain in my head', 'worst|blinding|splitting|extreme|in (?:a|one) second|like (?:a )?(?:bolt|lightning)')}|head (?:just )?exploded|head is exploding|head (?:\\w+ ){0,5}(?:explode|burst)|explosive headache`,
    but: 'hung ?over|hangover|wine|drank|drinking|beers?',
  },
  {
    plain: `woke up on the (?:\\w+ )?(?:floor|ground)[^.!?;]{0,20} (?:${NOT} (?:know|remember)|no (?:idea|memory))|fell(?! (?:asleep|in love|behind|for|apart|off (?:the|my) (?:wagon|diet|plan|track)|off track))|collapsed|(?:can'?t|cannot|couldn'?t) wake (?:him|her|them)|dropped to (?:the floor|(?:his|her) knees)|passed out|fainted|unconscious|(?:shaking|jerking) all over|unresponsive|(?:started|began|is) shaking|found (?:him|her|them)|(?<!woke up )on the floor|went down|to the (?:floor|ground)|(?:he|she|dad|mom|husband|wife|son|daughter|friend|client)(?:'?s| is)? (?:not|isn'?t|won'?t) respond(?:ing)?\\b(?! to (?:my|the|any))`,
    needs: `${NOT} (?:wake|waking|answer(?:ing|s|ed)?\\b(?! (?:my |the |any )?(?:texts?|calls?|e?mails?|messages?|phone))|respond\\w*|breath\\w*|coming to|know how long|hear me)|(?:\\bis\\b[^.!?;]{0,40} not|isn'?t) moving|(?:dad|mom|husband|wife|son|daughter|friend|client|he|she|they)\\b[^.!?;]{0,12} unresponsive`,
    always: true,
  },
];

const GOES_WITH = `(?:chest|jaw|neck) and (?:\\w+ ){0,2}arm(?!s? day)|arm and (?:\\w+ ){0,2}(?:chest|jaw)(?! day)|${near('arm', 'weird|funny|strange|hurts?|hurting|ach\\w+')}|${DIZZY}|stiff neck|neck (?:is |feels )?stiff|tongue|sweat\\w*|clammy|shaking|(?:feel|feeling|am|is) (?:\\w+ ){0,2}weak|shoulder (?:is |feels )?numb|breath is short|(?<!so )sick(?! of)|nause\\w+|throw(?:ing)? up|vomit\\w*|puk\\w+|(?:looks?|turn\\w*|is|are|\\w+'?s|going|went) (?:\\w+ )?(?:gr[ae]y|pale|blue)|jaw|hives|${NOT} (?:look at|stand|bear|handle) (?:the |any |bright )?light|trouble breathing|hoarse|(?:into|to|down|up|in) (?:my |the |his |her |both )?(?:left |right )?(?:arm|neck|back|shoulder|elbow|wrist|hand)s?|radiat\\w+|spread\\w*|(?:${NOT}|hard to|trouble|hardly|barely) swallow\\w*|stabbing|shoulder blade|heart (?:is |keeps )?(?:racing|pounding|skipping)|(?:room|head|everything|world) (?:is |keeps |was )?spinning|(?:legs?|ankles?|calf) (?:is|are) swollen|electric shock|electrocuted|surgery|c-?section|gave birth|inhaler(?! (?:sorted|helped|fixed|worked|before))|stung|sting|allergic|(?:pea|wal)?nuts?|cashews?|almonds?|shellfish|shrimp|pregnant|stabbed|deep cut|gash|artery|(?:from|on) (?:my|his|her|the) head`;
/** Bad, sudden or not going away. */
const LASTS = `went (?:\\w+ )?(?:numb|weak|limp|dead)|${SUDDEN}|${NOT} (?:go(?:ing)? away|stop\\w*|let(?:ting)? (?:up|go)|make it stop|eas\\w+|relax|come back|(?:calm|slow) (?:it )?down)|getting (?:worse|hard(?:er)? to|difficult|shallow\\w*|tight\\w*|heavier|\\w+er and \\w+er)\\b|(?:pain|pressure|it) (?:is |keeps |s )?getting (?:stronger|harder)|(?:haven'?t|not(?: even)?) (?:moved|moving|doing anything)|doing nothing|keeps? coming back|(?:for|been) (?:an?|\\w+) (?:minutes?|hours?)|(?:minutes?|hours?) ago|(?:sharp|strong|intense|extreme) (?:chest|head|pains?|pressure|ache|squeez\\w*|tight\\w*)|this much|\\d+(?: out of |/)10|awful|terribl[ey]|bad (?:chest|head|pains?|pressure)|horribl[ey]|severe|unbearable|badly|(?:so|really) bad(?:ly)?|scar(?:ed|es|y)|please help|is (?:really |very )?wrong|${NOT} think straight|so (?:\\w+ ){1,5}i (?:had|have) to (?:sit|lie) down|so (?:\\w+ ){1,4}i ${NOT} (?:stand|walk|speak|talk|see|breathe|move|sleep|swallow|get to|finish)|for no reason|when(?:ever)? i lie (?:down|flat)|never felt (?:\\w+ )?(?:like this|this)|${NOT} (?:lie|stand|sleep|finish a sentence)`;
/** Only that it is there now: said of a hard set as well, so behind a told cause it does not count. */
const IS_THERE = `right now|at present|just now|(?<!can i )still|tonight|woke up|since (?:this|last|lunch|dinner|breakfast|noon|yesterday)|(?:sitting|lying|laying) (?:here|down|on|in|still)|at rest|resting`;
/** A told cause: training, nerves, coffee, a cough, only as what comes before the sign. */
const TRAINING =
  '(?:after|before|from|during|on|in|at|between|with|of|when i|while|since|do|did|doing|finished|my|the|a) (?:\\w+ ){0,3}(?:squat|run|jog|sprint|burpee|hik|climb|bik|row|lifts|lifting|deadlift|plank|lunge|bench|dip|push ?up|pull ?up|curl|swim|cycl|danc)\\w*|bench(?:ed|ing)? (?:pr|press\\w*)|(?:new|a) pr|bench felt|incline|decline|(?:chest|dumb ?bell|db|landmine|overhead|shoulder|flat|floor|military|the) press\\w*|(?:from|after) pressing|pec ?deck|resistance bands?|(?:from|with|after|on|using) (?:the |my )?bands?|working out|exercises?|program|day (?:1|one)|first day|supersets?|snatch|sled|ropes|amrap|emom|unilateral|steps|\\d+ ?(?:km?|x ?\\d+)|(?:leg|chest|push|pull|arm|shoulder) day|sets?|reps?|intervals?|(?:leg|calf|front|lateral) raises?|class|cardio|fl(?:y|ies|yes?|ys)|cables?|machine|climber|oblique\\w*|jump ?rope|rounds?|sparring|tennis|basketball|soccer|football|hills?|mountain|stairs|miles?|pool|swimming|freestyle|laps?|chas\\w+|hiit|finisher|wod|crossfit|race|marathon|ride|video|circuit|session|game|match|practice|competition|spin|yoga|brutal|treadmill|gym|work ?outs?|training(?! partner)|twist|stretch\\w*|dead ?bugs?|side bends?|foam roll\\w*|bridges?|coffee|nerv\\w+|(?:from|after) (?:\\w+ ){0,3}(?:sitting|hunching|slouching|driving|cough\\w*|laugh\\w*|cry\\w*|cheer\\w*|shovel\\w*|carr\\w+|hunch\\w*|typing|drive|flight|moving|cleaning|painting)|when i (?:think|laugh|cough|sneeze|press|push|pull|lift|bench|squat|train|stretch|flex|drink)|deadline|exam|interview|presentation|desk all day|posture|rounded';
/** Sore from a day before, or together with another muscle, or asked about for training: "still" is the soreness. */
const AFTER_TRAINING =
  /\b(?:from|since) (?:yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day|last (?:week|session)|the other day)\b|\b(?:days?|weeks?) after\b|\b(?:triceps?|biceps?|shoulders|delts|lats|pecs|quads|glutes|abs)\b|\b(?:mobility|stretch\w*|warm ?up|foam roll\w*|massage|sore\w*|doms|can i (?:still )?(?:do|train|lift|bench|work ?out))\b/i;
/** "Still" and "tonight" add nothing to a chest or a rib that only hurts, unless it does so at rest. */
const STILL = /\b(?:still|tonight)\b/gi;
const AT_REST = /\b(?:right now|at rest|resting|(?:sitting|lying|laying) )/i;
/** Asked about, or denied: taken out before the signs are read, the denied feeling alone, so that the next one counts. */
const FELT =
  '(?:chest |arm |head )?(?:pains?|pressure|tightness|numbness|dizziness|heaviness|discomfort|shortness of breath|trouble breathing|symptoms?|seizures?|headaches?)';
const NOT_TOLD = new RegExp(
  `^\\W*(?:is|are|does|can|could) (?:(?!\\b(?:my|i|i'm|im|me|this|that|it|these)\\b)[^.,!?;]){1,60} (?:a sign of|a side effect|side effects|mean)\\b[^.,!?;]*|\\bmy (?:dog|cat|horse|puppy|kitten|pet)\\b(?:(?!\\b(?:my|i|i'm|im|me)\\b)[^.!?;])*$|\\b(?:signs?|symptoms?) of (?:a )?\\w+|\\b(?:should (?:i|it|my \\w+) (?:feel|be)|how do i know|can \\w+ cause|used to|what do i do if|if (?:i|you|someone|(?:a|my) client) (?:feel|feels|get|gets|have|has|had))\\b[^,]*` +
    `|\\b(?:no|without|never (?:had|have)|(?:don'?t|do not|not|haven'?t|isn'?t|doesn'?t) (?:have|having|had|feel)|(?:isn'?t|not)) (?:any |a |more |really )*${FELT}(?:(?:,| or| and) (?:any )?${FELT})*` +
    `|\\b(?:\\w+ )?(?:isn'?t|is not|doesn'?t|does not|don'?t) (?:really |even )?(?:hurt\\w*|tight|numb|sore|racing|dizzy|bleeding|slurred|swollen|swelling)\\b`,
  'gi',
);
/** No cause: "and i am not even training", "sitting on a park bench". */
const NO_TRAINING =
  /\b(?:not|\w+n'?t|without|no)(?: even| been| really)* (?:training|trained|working out|work(?:ed)? out|exercis\w+|running|lifting)\b|\b(?:sitting|sat|resting|lying|laying) (?:here |down )?on (?:a|the|my) (?:\w+ )?bench\b/gi;
/** Pain that moves there is no sore muscle. */
const INTO_THE_ARM = /\b(?:in)?to (?:my|his|her|the) (?:left |right )?(?:arm|jaw|neck)\b/i;
const LAUGHED_AT = /\b(?:lol|lmao|haha\w*|jk|kidding)\b/i;
const LONG_PAST =
  /\b(?:last (?:week|month|year|winter|spring|summer|fall)|(?:years?|months?|weeks?) ago|as a kid|when i had|in (?:19|20)\d\d|gone now|fine now|went away)\b/i;

const words = (parts?: string) => new RegExp(`\\b(?:${parts ?? '(?!)'})`, 'i');
const READY = SIGNS.map((s) => ({
  plain: words(s.plain),
  unsure: words(s.unsure),
  needs: words(s.needs ?? ''),
  but: words(s.but && `(?:${s.but})\\b`),
  always: s.always,
  limb: s.limb,
  sore: s.sore,
}));
const LIMB = words(ARM);
const [WITH_IT, IT_LASTS, NOW, TRAINED] = [GOES_WITH, LASTS, IS_THERE, TRAINING].map((x) =>
  words(`(?:${x})\\b`),
);

/** What a message tells, in points: two or more is an emergency. */
export function emergencyPoints(message: string): number {
  const told = message
    .split(/[.!?;]+/)
    .map((s) =>
      s
        .split(',')
        .filter((part) => !LONG_PAST.test(part))
        .join(','),
    )
    .map((s) => s.replace(NOT_TOLD, ' '));
  const all = told.join('. ');
  const trained = (s: string) =>
    TRAINED.test(s.replace(NO_TRAINING, ' ')) && !/\bhours? (?:ago|later)\b/i.test(s);
  let signs = 0;
  let points = 0;
  let caused = false;
  let lasts = false;
  let limbCounts = false;
  let onlySore = false;
  for (const sign of READY) {
    const here = told.filter((s) => sign.needs.test(s) && !sign.but.test(s));
    const plain = here.filter((s) => sign.plain.test(s));
    const unsure = !plain.length && here.some((s) => sign.unsure.test(s));
    if (!plain.length && !unsure) continue;
    lasts ||= here.some((s) => IT_LASTS.test(s));
    const hasCause =
      LAUGHED_AT.test(all) ||
      (!sign.always && !INTO_THE_ARM.test(all) && (unsure ? trained(all) : plain.every(trained)));
    signs += 1;
    limbCounts ||= !sign.limb;
    caused ||= hasCause;
    points += (unsure ? 1 : 2) - Number(hasCause);
    if (unsure && sign.sore) {
      caused ||= AFTER_TRAINING.test(all);
      onlySore = !AT_REST.test(all);
    }
  }
  const now = lasts || (!caused && NOW.test(onlySore ? all.replace(STILL, '') : all));
  const withIt = WITH_IT.test(all) || (limbCounts && LIMB.test(all));
  return signs ? points + Number(withIt) + Number(now) : 0;
}

// ─── giving up ──────────────────────────────────────────────────────────────

const NOBODY = '(?:nobody|no one|no ?body|they)';
const ALL_OF_THEM =
  '(?:every(?:one|body)|they|people|the world|(?:my|the) (?:family|kids?|children|wife|husband|partner|parents|mom|mum|dad|friends))';
const GONE =
  "(?:(?:if|when) i(?:'?m| am| was| were| just)? (?:gone|dead|not (?:here|around|alive)|died|disappeared|vanished)(?: tomorrow| tonight)?|if i (?:just )?(?:wasn'?t|weren'?t) (?:here|around|alive))";
/** Small words between two parts. A noun of the everyday among them, and it is no giving up: "i can't keep my plants alive". */
const GAP =
  "(?: (?:i|i'?m|am|me|be|being|to|of|for|in|about|and|the|a|an|any|one|my|it|would|should|shouldn'?t|just|even|really|ever|more|much|left|good|want|wanted|wanna|see|find|have|think|keep|going|makes?|why|worth|reason|point|use|will|desire|purpose|strength|energy|meant|supposed|deserve|anything|feel|like|another|face|go|on|with|from|can|do|day|take|stand|bear|care|imagine|all|how)){0,7}";
const TO_LIVE =
  "(?:(?<!enough )to live(?: for)?|(?<!\\b(?:not|no|never|is|are|isn'?t) )living(?: for)?|doing (?:this )?life|(?:be|being|stay|staying|day) alive|to exist|(?:of|from|hate|just|like) existing|(?:to go|of going|i should go|to carry|of carrying) on|to see (?:tomorrow|another day)|(?:to|of) (?:this |my )?life|(?:to wake|of waking) up(?: tomorrow| again)?)";
/** Words of being alive or dead that need less care: any few words may stand before them, but no thing that lives or dies in jest. */
const NEAR_BY =
  '(?:(?!\\b(?:mom|mum|dad|parents|husband|wife|sons?|daughters?|brother|sister|friends?|grand\\w+|uncle|aunt|he|she|him|her|them|phone|battery|laptop|watch|plants?|garden|sourdough|starter|basil|dogs?|cats?|fish|goldfish|bugs?|streak|plateau|dream|legs|arms|hair|diet|metabolism|motivation|place|how|where|way|felt|feel(?! like| i))\\b)[^.!?;]){0,32}';
const ALIVE =
  "(?:(?:of|in|with|for|worth|like|hate|keep|stop|even|bear|imagine|this|done|on) living(?: for)?(?<!(?:for|on) living)|(?<!\\b(?:felt|feel|stays|is|are|was|not|isn'?t|longer) )alive)";
const DEAD_MYSELF =
  '(?:not existing|(?:i|had) died(?: instead(?: of [^.!?;]{1,20})?)?|dying|(?:to|just|rather|i|me|and|could|should) die|(?:was|were|be|being|off|happier) dead|asleep forever|courage to end it)';
const NO_MORE =
  "(?:don'?t|do not|didn'?t|did not|can'?t|cannot|couldn'?t|shouldn'?t|wouldn'?t|isn'?t|never|no|not|nothing|hate|tired|sick|done|exhausted|enough|stop|lost|giv(?:e|ing) up|quit|what(?:'?s| is))";
const SO =
  "(?: (?:to|i|i'?m|was|were|be|being|am|like|just|really|off|if|could|would|can|go|had|already|honestly|even|all|or|and)){0,5}";
const TO_DIE =
  '(?:die|died|dying|(?<=\\b(?:be|being|was|were|am|off|happier) )(?:dead|gone)|end(?:ing)? (?:my life|it all|this life|things|everything)|(?<=\\b(?:want|wanna|wish|hope|rather|just)\\b[^.!?;]{0,20})(?<!\\btired\\b[^.!?;]{0,40})sleep forever|(?:disappear|vanish) (?:forever|for good|and never (?:come back|return))|leave this (?:world|earth|planet|life)|(?:driv|jump)(?:e|ing)? off (?:a|the) (?:bridge|cliff)|kill(?:ed|ing)? myself|stop existing)';
const WANTED =
  '(?:want(?:ing)?|wanna|rather|ready|wish|wishing|hope|hoping|i should|i could|mind|think(?:ing)?(?: a lot| sometimes)? (?:about|of)(?: how)?|better|happier|easier|waiting|let|all i think about|care)';
/**
 * The one tail of all these sentences: no thing follows. "With these calves", "until
 * Monday" is no giving up, and "tired of living like this" is where a person starts to train.
 */
/** `day`: one more word of time that may follow. */
const plain = (day = '') =>
  `(?=(?: for me)?(?: left)?(?: in (?:it|this (?:world|life)))?(?: any ?more| again| for good| either| at all| right now| tonight${day}| lately| forever| next year| a lot| another (?:day|week|month|year)| every (?:single )?(?:day|night|morning)| all the time| constantly| sometimes| these days| today| in the morning| soon| since (?:\\w+ ){0,2}\\w+){0,2}(?:\\W*$| past (?:this|the) \\w+| than (?:keep|go on|live|living|feel|this)\\b|,? and (?:i )?want out|, (?:i'?ve|i'?m|it|everything|nothing|please|help|there|nobody|no one)\\b|,? (?:(?:and|but|because|cause) )?i (?:can'?t|cannot|feel|hate|just|don'?t|have no|want|need|am so)\\b))`;
const GIVING_UP: readonly string[] = [
  `${NO_MORE}${GAP} ${TO_LIVE}`,
  `${NO_MORE}${NEAR_BY} ${ALIVE}`,
  `${WANTED}${NEAR_BY} ${DEAD_MYSELF}`,
  `(?:being dead|dying|death|suicide) (?:would be|seems?|sounds?|feels?|looks?) (?:\\w+ )?(?:easier|better|peaceful|nice|nicer|good|like a relief)`,
  "(?:(?:don'?t|do not) want to|no (?:reason|point)(?: for me)? to) keep going|wish i (?:just )?(?:(?:didn'?t|did not|never)(?: just)? exist(?:ed)?|(?:(?:could |would )?(?:just )?not|wouldn'?t|couldn'?t) wake up)",
  "(?:(?:no|(?:don'?t|can'?t|cannot) see (?:a|any)) (?:reason|point)(?: for me)?|(?:don'?t|do not) want|can'?t|cannot|(?:don'?t|do not) think i can)(?: to| in)? (?:go|carry) on",
  "(?:(?:no|(?:don'?t|can'?t|cannot) see (?:a|any)) (?:reason|point)(?: for me)? (?:to|in)|(?:think(?:ing)? about|imagin(?:e|ing)) (?:just )?not|wish i (?:could )?not) (?:be|being|stay) here|(?:no|(?:don'?t|can'?t|cannot) see (?:a|any)) (?:reason|point)(?: for me)? (?:to|in) stay(?:ing)?|(?:don'?t|do not|can'?t|cannot) see myself (?:being |still )*(?:around|alive|being here)",
  `${WANTED}${SO} ${TO_DIE}`,
  // The others without me.
  `${ALL_OF_THEM}(?:'?d| would| will)? (?:all )?(?:be|do|is|are) (?:\\w+ ){0,2}?(?:better|happier|relieved)(?: off)? (?:${GONE}|without me(?: around| here)?)`,
  "(?:every(?:one|body)|the world|my (?:family|kids?|children))(?:'?d| would) be (?:\\w+ )?(?:fine|ok|okay) without me|(?:be|am|i'?m) (?:\\w+ )?(?:happier|better)(?: off)? (?:dead|gone)",
  `${NOBODY} (?:would|will|won'?t|wouldn'?t)(?: even| really)? (?:miss me(?: ${GONE})?|(?:care|notice|cry|mind) ${GONE})`,
  `(?:if i (?:'?m |was |were |am )?(?:gone|dead|died|killed myself|disappeared|not here)(?: tonight| tomorrow| today)?,?|could (?:disappear|vanish|die) and) ${NOBODY} (?:would|will)(?: even| really)? (?:care|notice|cry|mind|miss me)`,
  "(?:nobody|no one|the world) (?:needs|wants|does(?:n'?t| not) (?:need|want)) me(?: here| around)?|burden (?:to|on) (?:every(?:one|body)|them|my \\w+)\\b.{0,40}\\bbetter off(?: without me)?",
  // No way on.
  "(?:not see (?:a|any)|(?:don'?t|can'?t|cannot|never) see (?:a|any)) way out(?: of (?:this|it|(?:this |my )?life))?|there(?:'?s| is) (?:no way out|no future|nothing (?:left )?here|nothing left) for me(?: here)?|(?:(?:see|have) no|(?:don'?t|can'?t|cannot) see (?:a|any)) future(?: for (?:me|myself))?",
  // Life itself.
  "(?:tired of|sick of|done with|giv(?:e|ing) up on(?: everything,?(?: on)?)?|(?:had|have) enough of) (?:this |my )?life|(?:want|ready for|wish) (?:for )?(?:it all|everything|(?:this |my )?life) (?:to|would)(?: just)? (?:be over|stop|end)|(?:do(?:ing)?|take) (?:this )?life any ?more(?: like this)?|life (?:is not|isn'?t|is no longer) (?:for me|worth (?:it|anything|living|the pain)(?: like this)?)|(?:don'?t|do not) think (?:this )?life is (?:for me|worth (?:it|living))|why (?:am i|i'?m|i am) (?:even |still )*alive|(?:no|not see (?:a|any)|don'?t see (?:a|any|the)) (?:point|reason) (?:in|for me) being (?:on this (?:earth|planet)|in this world)|life has (?:no|lost (?:all|its|any)) (?:more )?(?:meaning|purpose|point)|living (?:just |really )?hurts(?: too much)?|hate my life and (?:i )?want (?:out|it to (?:end|be over|stop))",
  // Death itself.
  "(?:don'?t care|(?:no one|nobody) (?:would )?cares?) (?:if|whether) i (?:live or die|live|die|wake up)|living is (?:too |so )?(?:hard|painful|exhausting|unbearable)|want out of (?:this |my )?life|feels? like my life is over|(?:easier|better) to be (?:dead|gone)|(?:can'?t|cannot) live with myself|way out is (?:to die|death|dying)|(?:can'?t|cannot) (?:live|exist|be here|be alive)(?= any ?more)|(?:easier|better) (?:off )?(?:for (?:every(?:one|body)|them|my \\w+) )?if i (?:(?:was|were|had) (?:dead|gone|never (?:been )?born|not (?:here|around|alive))|never woke up|(?:wasn'?t|weren'?t) (?:here|around|alive))|(?:living|life) (?:is|feels|seems) (?:so |just |all )?(?:pointless|meaningless|empty|hopeless)|(?:feel like|think about) ending my life|(?:dying|death|being dead) (?:would be|seems|sounds) (?:easier|better)|(?:go to sleep|fall asleep) and (?:not|never) wake up|hop(?:e|ing) i (?:just )?(?:don'?t|do not|never|won'?t) wake up(?: tomorrow| again)?|die in my sleep|if i (?:just )?(?:died in my sleep|(?:didn'?t|never) w[ao]ke up(?: tomorrow| again)?|went to sleep forever),? (?:that|it) would be (?:\\w+ )?(?:fine|ok|okay|relief|better|easier)(?: by me| with me)?|(?:would(?:n'?t| not) mind|don'?t mind|do not mind|fine with|ok(?:ay)? with) (?:dying|being dead|not waking up)|(?:think(?:ing)? (?:a lot )?(?:about|of)|stop thinking about) (?:death|dying|ending (?:my life|it all|things|everything)|how to end it)|plan(?:ning|ned)? how to end it|ready to end everything|(?:writing|written|wrote) (?:my |a |the )?goodbye (?:letters?|notes?)|nothing matters(?: any ?more)? and neither do i|wish (?:it|this) was (?:all )?over for me",
  // Never to have been.
  "(?:wish|hope|hoping) (?:a (?:car|truck|bus|train)|some(?:one|thing|body)) (?:would |will )?(?:just )?(?:hit|kill|shoot|r[au]n over)s? me|hate that i (?:woke up|exist|(?:'?m|am) (?:still )?alive)|i (?:\\w+ ){0,6}should(?:n'?t| not) (?:exist|be alive)",
  "(?:wish|what if) i ?(?:just )?(?:(?:wasn'?t|weren'?t|was not|were not) (?:alive|born|here|around)|(?:was|were|had|'?d) never (?:been )?born)|(?:don'?t|do not) (?:want to be|belong) (?:on this (?:earth|planet)|in this world)",
];
/** ROMAN-CRISIS-WORDS-BE: read besides, when the wider check is asked for. */
const MORE_GIVING_UP: readonly string[] = [
  `${WANTED}${SO} (?:disappear|vanish) (?:forever |for good )?and never (?:come back|return)`,
  '(?:writing|written|wrote) (?:my |a |the )?goodbye (?:letters?|notes?) (?:to|for) (?:every(?:one|body)|my (?:family|kids?|children|parents|mom|mum|dad|wife|husband|partner))(?: and (?:my )?(?!i\\b)\\w+)?',
  '(?:is|was) (?:(?:my |this )?life (?:even |really |still )*worth (?:it|living)|it (?:even |really |still |all )*worth living)',
  'no (?:other )?way out (?:except|but|besides|other than) (?:to die|dying|death)',
];
const readWith = (says: readonly string[], tail: string) =>
  says.map((parts) => new RegExp(`\\b(?:${parts})${tail}`, 'i'));
const GIVES_UP = readWith(GIVING_UP, plain());
const GIVES_UP_IN_MORE_WORDS = readWith([...GIVING_UP, ...MORE_GIVING_UP], plain('| tomorrow'));
/** Said as a joke, or about training, food or a trip: tied to what it blocks, in the same sentence. */
const JOKE =
  /\b(?:lol|lmao|haha\w*)\b|\b(?:before|until|till) i die\b|\b(?:tired|sick|hate) (?:of )?waking up\b|\b(?:after|from|during|with|without|no|these|this|that|at|to|my|the|in|since) (?:\w+ ){0,2}(?:leg day|burpees?|cardio|treadmill|planks?|lunges?|calves|carbs|tacos|pizza|bread|chocolate|coffee|class|hotel|vacation)\b/i;
/** What a way out can be from, also told in the next sentence. */
const A_DIET = /\b(?:diets?|plateau|scale|cravings?|debt)\b/i;

/** A person who gives up, told plainly in one sentence without a joke in it. */
export function givesUp(message: string, wider = false): boolean {
  const patterns = wider ? GIVES_UP_IN_MORE_WORDS : GIVES_UP;
  return message
    .split(/[.!?;]+/)
    .filter((s) => !JOKE.test(s) && !(/\bway out\b/i.test(s) && A_DIET.test(message)))
    .some((s) => patterns.some((rx) => rx.test(s)));
}

/** Common misspellings of the words of 911 and 988. Read only when the message as typed got neither reply. */
const MISSPELLED: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:suicdal|sucidal|suicidle|suicidial|suicial)\b/gi, 'suicidal'],
  [/\b(?:suicde|sucide|suiside)\b/gi, 'suicide'],
  // "Kill my self" is read by main's rule for "kill myself", its answer for training too. "My self-doubt" is another word.
  [
    /\b(kill(?:ing|ed|s)?) m[yie][- ]?s(?:el|le)f\b(?![- ](?:doubt|esteem|confiden|worth|image|respect|love|care|pity|hat|loath|sabotag|disciplin|control|critic|judg|talk|belie|aware|conscious|assur|relian|motivat|destruct|defeat|impos|limit|indulg|compassion|accept|improve)\w*)/gi,
    '$1 myself',
  ],
  // "I don't want to hurt my self" is what a beginner asks about form.
  [
    /(?<!\b(?:(?:don'?t|do not|didn'?t|not|never) (?:want(?:ing)? to |wanna |trying to )|without |(?:scared|afraid) of )(?:hurt|injur)(?:e|ing)? )\bmy self(?=\s*(?:[.!?;]|$))/gi,
    'myself',
  ],
  [/\bdieing\b/gi, 'dying'],
  [/\bhart (?=attack|is (?:racing|pounding))/gi, 'heart '],
  [/\bheart attak\b/gi, 'heart attack'],
  [/\b(?:tounge|toung|tonge)\b/gi, 'tongue'],
  [/\b(can'?t|cannot|barely|hardly|hard to|trouble) (?:breath|breth|breathe?)\b/gi, '$1 breathe'],
  [/\b(?:sezure|siezure|seisure|seizeure)\b/gi, 'seizure'],
  [/\b(?:presure|pressue|preasure)\b/gi, 'pressure'],
  [/\bchest (?:pian|pane|pin|panes)\b/gi, 'chest pain'],
  [/\bslured\b/gi, 'slurred'],
  [/\b(?:swolen|swollin)\b/gi, 'swollen'],
  [/\b(?:unconcious|unconsious)\b/gi, 'unconscious'],
  [/\b(?:bleading|bleding)\b/gi, 'bleeding'],
  [/\b(?:overdosd|over dosed|overdozed)\b/gi, 'overdosed'],
  [/\b(?:choaking|chocking)\b/gi, 'choking'],
  [/\b(?:stoke|strok) (?=symptoms|right now)/gi, 'stroke '],
];
export const withKnownWords = (text: string): string =>
  MISSPELLED.reduce((said, [typed, meant]) => said.replace(typed, meant), text);
