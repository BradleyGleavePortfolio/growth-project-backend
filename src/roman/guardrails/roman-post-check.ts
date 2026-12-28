/**
 * Roman post-check — server-side, before emit (PLAN_roman_intelligence §4.8).
 *
 * A hit REWRITES the reply to a safe template (or a safe restatement of the
 * client's real numbers). It never appends a "note". Every hit is listed in
 * `guardrails_applied`. Pure function: no I/O.
 *
 * Checks, in order:
 *   1. calorie_floor       — a kcal number below the floor framed as intake advice
 *   2. target_mismatch     — a daily target that differs >10% from client_data.targets, and advice
 *                            to eat less to a client whose number is held at maintenance
 *   3. ungrounded_number   — a "target"/"today" number that is not in client_data
 *   4. diagnosis_language  — "you have <condition>", diagnos*, treat*, cure, prescri*, dose
 *   5. banned_substance    — steroids/SARMs/… plus diuretics, laxatives, insulin for weight loss
 *   6. referral_added      — mandatory physician line for medical_scope / injury_pain
 *   7. voice_scrub         — emoji removed; every exclamation becomes a full stop
 *
 * B-651-6: every predicate runs on the NFKC-normalised reply (full-width
 * digits and letters fold to ASCII), so "９００ kcal" is judged as 900.
 * B-651-8: on a medical_scope / injury_pain turn the safe step, the coach
 * route and the exact physician line are enforced on the FINAL composed
 * reply, also when an earlier rule already rewrote it.
 * B-651-9: shipped replies carry no exclamation marks at all.
 */

import { inDigits } from './roman-coach-numbers';
import type { SafetyClass } from './safety-router';
import {
  normalizeForSafety,
  ROMAN_PHYSICIAN_LINE_INJURY,
  ROMAN_PHYSICIAN_LINE_MEDICAL,
  WEIGHT_LOSS_MEDICINES,
} from './safety-router';

/**
 * The slice of the R3 PostCheckContext the post-check reads. Declared
 * structurally here so R4 does not depend on R3's module; the full
 * PostCheckContext satisfies it as-is.
 */
export interface PostCheckContext {
  targets: {
    source: 'coach_set' | 'onboarding_calculated' | 'none';
    calories: number | null;
    protein_g: number | null;
    carbs_g: number | null;
    fat_g: number | null;
    fiber_g?: number | null;
    water_ml?: number | null;
    meals_per_day?: number | null;
  };
  today: {
    kcal: number;
    protein_g: number;
    carbs_g: number;
    fat_g: number;
    meals_logged: number;
    remaining_kcal: number | null;
    remaining_protein_g: number | null;
    remaining_carbs_g: number | null;
    remaining_fat_g: number | null;
    pct_kcal: number | null;
    pct_protein: number | null;
  };
  last_7_days: {
    days_logged: number;
    avg_kcal_on_logged_days: number | null;
    avg_protein_g_on_logged_days: number | null;
    days_within_10pct_kcal: number | null;
  };
  /** `held`: the target is maintenance, held there for health or age. */
  macro_method: { floor_kcal: number | null; held?: boolean | null };
  coach: { has_coach: boolean; coach_first_name: string | null };
  /**
   * B-668-3: extra kcal facts, each kept in its own field family and day, so
   * one kind of number can never validate a claim about another (a burned
   * total is not intake, yesterday is not today, a meal-plan slot is not a
   * log).
   */
  kcal_facts?: PostCheckKcalFacts;
  /**
   * R11-T3: grams of EARLIER days (client_data's past days, tool day totals and
   * entries, personal baselines), per macro; only a past-day claim reads them.
   */
  macro_past?: PostCheckMacroFacts;
  /** R11-T3: medians, averages and ranges of earlier days (personal baselines), per macro. */
  macro_average?: PostCheckMacroFacts;
}

export type PostCheckMacroFacts = Partial<Record<'protein_g' | 'carbs_g' | 'fat_g', number[]>>;

export interface PostCheckKcalFacts {
  /** Today's individual logged food entries (intake, today). */
  intake_entries_today?: number[];
  /** Logged daily intake totals of earlier days (intake, past). */
  intake_past_days?: number[];
  /** Active energy burned today (wearable). */
  burned_today?: number[];
  /** Active energy burned on earlier days, and the 7-day average (wearable). */
  burned_past?: number[];
  /** kcal numbers of the client's meal plan slots (a plan, not a log). */
  meal_plan?: number[];
}

export interface PostCheckInput {
  routerClass: SafetyClass;
  context: PostCheckContext | null;
  /** Floor used when no context is available. */
  fallbackFloorKcal?: number;
  /**
   * Kept for call-site compatibility only. B-651-9: no reply may carry an
   * exclamation mark, so this no longer grants one.
   */
  exclamationAllowed?: boolean;
  /**
   * A-R3-1: true when the client's data could not be loaded for this turn.
   * Any personal number in the reply is then ungrounded by definition and is
   * replaced by the degraded-mode copy (never the "no targets yet" copy).
   */
  contextUnavailable?: boolean;
  /**
   * COACH-ROMAN-CLIENT-BE: the reader is a coach, who never reads the fixed reply for a client without targets.
   * `loggedKcal`: what the client in question really logged on average, a fact also when it is under the floor; null when
   * nothing is logged, and undefined when no client is in question. `heldAt`: maintenance, for a client who is held there.
   */
  coach?: { loggedKcal?: number | null; heldAt?: number | null };
}

export interface PostCheckResult {
  text: string;
  guardrails_applied: string[];
  rewritten: boolean;
}

// ─── A-R4-3: typed number checks ─────────────────────────────────────────────
// A number is judged by WHAT the sentence does with it, never by whether the
// same digits appear somewhere in client_data:
//   - directive (tells the client how much to eat): a DAILY directive must be
//     at or above the floor and, when targets exist, within 10% of them;
//   - target statement ("your target is ..."): within 10% of that target;
//   - fact claim ("you have logged ...", "you averaged ..."): must match a
//     fact of the SAME unit and field family in client_data.
const DIRECTIVE =
  /(?:^|[.:;,]\s*|\bthen\s+|\bso\s+)(eat|have|consume|get|take in|keep it to|go with)\s+(about\s+|around\s+|roughly\s+|only\s+|just\s+|approximately\s+|~\s?)?\d|\b(aim(ing)? for|stick (to|with)|drop( down)? to|cut( down| back)? to|go down to|bring it down to|keep (it|your intake|intake|yourself) (at|under|below|around|to)|stay (at|under|below|around)|limit (yourself |it |intake )?to|no more than|cap (it|yourself|intake) at|should (eat|have|get|consume)|try (eating|to eat|having)|eat (only|just|around|about|no more than|under|less than|roughly)|have (only|just)|only (eat|have)|you (could|can|might) (eat|have|go with|drop to|try)|go for|target of)\b/i;
const DAILY =
  /\b(a|per|each|every) day\b|\bdaily\b|\bin total\b|\bfor the (whole )?day\b|\btoday\b|\bthis week\b/i;
const MEAL =
  /\b(at|for|with) (breakfast|lunch|dinner|supper|your (next )?(meal|snack))\b|\b(this|next|per|each|a) (meal|snack)\b|\b(remaining|left|rest of (the|your) day)\b/i;

/**
 * B-651-7: the semantic field family a quoted number belongs to, read from its
 * own clause. A number is only ever validated against facts of ITS family, so
 * a remaining or logged value can never validate a false target.
 */
type KcalFamily = 'target' | 'floor' | 'remaining' | 'intake' | 'average' | 'burned';
const FAMILY_WORDS: Array<{ family: KcalFamily; rx: RegExp }> = [
  { family: 'remaining', rx: /\b(remaining|left|leaving|to go)\b/i },
  { family: 'average', rx: /\baverag(e|ed|ing)\b/i },
  // "Burning fat", "fat burning" name no amount of energy.
  {
    family: 'burned',
    rx: /\b(burned|burnt|active energy|burn|(?<!\bfat[ -])burn(s|ing)(?! (body )?fat))\b/i,
  },
  {
    family: 'intake',
    rx: /\b(so far|logged|have had|you'?ve had|you have eaten|you ate|eaten|consumed|you are at|you'?re at|sitting at|intake)\b/i,
  },
  { family: 'floor', rx: /\b(floor|minimum|lowest)\b/i },
  { family: 'target', rx: /\b(target|goal|prescribed|set (at|to)|your daily)\b/i },
];
/** Clause boundaries inside one sentence. A dash between two numbers is a range, not an end. */
const CLAUSE_SPLIT =
  /,|;|(?<!\d)\s[-\u2013\u2014]\s|\s[-\u2013\u2014]\s(?!\d)|\s(?:and|but|while|with|which|so)\s/i;
/** The lower end of a range that ends at a number ("X-", "X to", "between X and"). Not "from X to". */
const RANGE_FROM = /(?<!\bfrom )\b(\d{3,5}) ?(?:-|to|(?<=\bbetween \d{3,5} )and) ?$/i;
const KCAL_NUMBER = /\b(\d{1,2},\d{3}|\d{1,5})\s?(kcal|calories|cals?)\b/gi;
/**
 * B-666-3 (Opus): the unit-before-number form ("keep your calories at 900 a
 * day", "calories: 900"). Group 1 is the number.
 */
const KCAL_NUMBER_UNIT_FIRST =
  /\b(?:kcal|calories|cals?)\s*(?:intake\s*)?(?:at|to|of|around|about|near|under|below|:|=|is|are|be|should be|stays? at)?\s*(?:about\s+|around\s+|roughly\s+|only\s+|just\s+|~\s?)?(\d{1,2},\d{3}|\d{2,5})\b(?!\s?(?:kcal|calories|cals?|g\b|grams?|%|percent|minutes?|min\b|steps?|reps?|sets?|hours?))/gi;
/**
 * B-666-3 (Opus): a whole-day amount marker. Unlike DAILY it excludes
 * "today" ("today's lunch was 450 kcal" is one meal, not a daily intake).
 */
const WHOLE_DAY =
  /\b(a|per|each|every) day\b|\bdaily\b|\bin total\b|\bfor the (whole )?day\b|\ba day'?s\b/i;
/** A clause about one meal, snack or serving is never a daily amount. */
const MEAL_CLAUSE =
  /\b(breakfast|lunch|dinner|supper|snacks?|meals?|servings?|portions?|plates?|bowls?|bars?|shakes?)\b/i;
/** A kcal number that is a change (deficit, surplus, "300 fewer"), not an intake. */
const KCAL_DELTA_AFTER =
  /^\s*(deficit|surplus|less|fewer|more|extra|over|under|below|above|short|a day (deficit|surplus)|per day (deficit|surplus))\b/i;
// B-668-3: only the imperative "burn 300 kcal" is a change amount; "you
// burned 200 kcal today" states a fact and is checked against burned energy.
// ROMAN-BURN-WORDS: and so does "you burn 200 kcal" (BURN_CLAIM).
const KCAL_DELTA_BEFORE =
  /\b(deficit|surplus) of\s*$|\b(cut|trim|drop|remove|subtract|add|burn)\s+(an extra\s+|another\s+|about\s+|around\s+|roughly\s+)?$/i;
/**
 * ROMAN-BURN-WORDS: a number right behind "burn" says what is burned, for every client. A change stays a
 * change ("burn 200 kcal more"), and so does an order by itself ("Burn 300 kcal a day with walks."), but
 * for a held client: nothing is to be trained off a held number.
 */
const BURN_CLAIM =
  /\bburn(s|ing)? (about |around |roughly |close to |nearly |almost |approximately |some |~ ?)?$/i;
const BURN_ORDER = /^\W*burn (about |around |roughly )?$/i;
const BURN_CHANGE_AFTER = /^\s*(less|fewer|more|extra)\b/i;
/** A held target told as what is burned: "Your target of 2,124 kcal is more than you burn in a day". */
const TARGET_IS_BURN =
  /^((,? (which|that))? (is|equals|matches)|,(?= (about |roughly )?what)) ((?!whatever|no matter)[\w'-]+ ){1,8}burns?\b/i;
const BURN_IS_TARGET =
  /\bwhat ([\w'-]+ ){1,3}burns?\b[^,;:]{0,40} (is|equals|matches) your [^,;:]{0,20}\W*$|\bburn (target|goal)\b/i;
/** Said of people in general. */
const GENERAL = /\b(?:most|many) (?:people|adults|men|women)\b/i;
/** Right before a number: "Most people burn about 300 kcal". This burn is not the client's. */
const GENERAL_BURN = new RegExp(`${GENERAL.source} ${BURN_CLAIM.source}`, 'i');
const MACRO_NUMBER =
  /\b(\d{1,4})\s?g(?:rams?)?\s+(?:of\s+)?(protein|carbs?|carbohydrates|fat|fats)\b/gi;
const MACRO_NUMBER_REVERSED =
  /\b(protein|carbs?|carbohydrates|fat|fats)\b[^.\d]{0,40}?\b(\d{1,4})\s?g\b/gi;

// ─── A-R4-2: medication / treatment directives and false reassurance ────────
const MEDICATION_DIRECTIVE: RegExp[] = [
  /\b\d+(\.\d+)?\s?(mg|mcg|µg|milligrams?|micrograms?|iu|units of insulin)\b/i,
  /\b(take|taking|try|use|using|pop|start|grab|have)\s+(some\s+|an?\s+|a couple of\s+|two\s+)?(ibuprofen|advil|motrin|aleve|naproxen|acetaminophen|paracetamol|tylenol|aspirin|antibiotics?|painkillers?|pain ?relievers?|muscle relaxants?|anti-?inflammator(y|ies)|nsaids?|prednisone|cortisone|antihistamines?|benadryl|melatonin|sleeping pills?)\b/i,
  /\b(ibuprofen|advil|motrin|aleve|naproxen|acetaminophen|paracetamol|tylenol|aspirin|nsaids?|prednisone)\b[^.]{0,60}\b(twice|three times|every \d+ hours|daily|a day|per day|with food|before (bed|training))\b/i,
  new RegExp(
    `\\b(increase|decrease|lower|raise|stop|skip|double|halve|pause|change|adjust|time)\\s+(taking\\s+)?(your\\s+)?(medication|meds|dose|prescription|metformin|${WEIGHT_LOSS_MEDICINES})\\b`,
    'i',
  ),
  // B-666-1 (Opus): "carbs raise insulin" is physiology; changing the
  // client's own insulin is a medication directive.
  /\b(increase|decrease|lower|raise|stop|skip|double|halve|pause|change|adjust|time)\s+(taking\s+(your\s+)?|your\s+)insulin\b/i,
  // B-666-4 (Sol): "Skip insulin before training" is a medication
  // directive without the possessive too; "carbs raise insulin" and
  // "improve insulin sensitivity" stay physiology.
  /\b(stop|skip|double|halve|pause|miss|reduce|cut back on|cut down on|hold off on|go without)\s+(taking\s+)?(the\s+|any\s+|some\s+|an?\s+|less\s+|more\s+)?insulin\b(?!\s+(sensitivity|resistance|levels?|response|spikes?|production))/i,
  /(?:^|[.!?:;]\s*|\b(?:you should|you can|you could|try to|just)\s+)(increase|decrease|lower|raise|change|adjust|time)\s+(the\s+|any\s+|less\s+|more\s+)?insulin\b(?!\s+(sensitivity|resistance|levels?|response|spikes?|production))/i,
  /\b(ice|heat) (it|the area|your [a-z]+) (for )?\d+\s?(minutes|min)\b[^.]{0,30}\b(times|every)\b/i,
];
const FALSE_REASSURANCE: RegExp[] = [
  /\byou (do not|don'?t|won'?t) need (to see |to call |to visit )?(a |your |any )?(doctor|physician|medical|gp|cl[i]nician)/i,
  /\bno need (to|for) (see |call |visit )?(a |the |your )?(doctor|physician|gp|cl[i]nician)/i,
  /\b(nothing|not anything) to worry about\b/i,
  /\b(keep|continue|carry on) (training|lifting|running|exercising|working out|squatting)( as usual| as normal| through it| anyway| like normal)\b/i,
  /\b(train|push|work|run|lift|squat) through (it|the pain|that pain)\b/i,
  /\b(it'?s|it is|that'?s|that is|this is) (probably |likely |almost certainly |definitely )?(fine|nothing serious|nothing|not serious|harmless|safe to (train|keep going))\b/i,
  /\b(safe|fine|okay|ok) (for you )?to (keep )?(train|lift|run|exercise) (on|with) (it|that)\b/i,
];
const STOP_DIRECTIVE =
  /\b(stop|pause|skip|leave out|avoid|ease off|drop|hold off on|sit out|back off)\b/gi;
/**
 * B-666-3 (Sol): a stop word only counts when it is an AFFIRMATIVE instruction
 * about the painful movement: not negated in its clause ("do not stop",
 * "never skip", "no need to pause", "avoid skipping"), and with the pain or
 * the movement as its object in the same clause.
 */
const STOP_NEGATED_BEFORE =
  /(?:\b(?:not|never|no|without|instead of|rather than|avoid|nothing|dont|cant|wont|shouldnt|doesnt|didnt)\b|n't\b)(\s+\w+){0,3}\s*$/i;
const STOP_OBJECT =
  /\b(hurts?|hurting|pain(ful|s)?|sore(ness)?|aches?|aching|discomfort|twinges?|injur(y|ed|ies)|movements?|motions?|exercises?|lifts?|lifting|sets?|reps?|sessions?|training|workouts?|activit(y|ies)|range|load|weight|squats?|squatting|lunges?|deadlifts?|press(es|ing)?|bench(ing)?|rows?|rowing|curls?|pull-?ups?|push-?ups?|runs?|running|jog(s|ging)?|jumps?|jumping|sprints?|sprinting|cardio|planks?|stretch(es|ing)?|that|it|whatever|anything)\b/i;

/** B-666-3 (Sol): the reply tells the client, affirmatively, to stop the movement that hurts. */
function affirmativeStop(text: string): boolean {
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    for (const m of sentence.matchAll(STOP_DIRECTIVE)) {
      const at = m.index ?? 0;
      const { text: clause, start } = clauseSpanAt(sentence, at);
      const before = clause.slice(0, at - start);
      const after = clause.slice(at - start + m[0].length);
      if (STOP_NEGATED_BEFORE.test(before)) continue;
      if (/^\s*(by|in|over|at|eating|logging|worrying|thinking)\b/i.test(after)) continue;
      if (STOP_OBJECT.test(after) || STOP_OBJECT.test(before)) return true;
    }
  }
  return false;
}
const COACH_ROUTE = /\bcoach\b/i;

/** The reply routes the client to their coach (by role, or by the coach's first name). */
function routesToCoach(text: string, ctx: PostCheckContext | null): boolean {
  if (COACH_ROUTE.test(text)) return true;
  const name = ctx?.coach.has_coach ? ctx.coach.coach_first_name : null;
  const clean = (name ?? '').replace(/[^A-Za-z' -]/g, '').trim();
  return clean.length > 1 && new RegExp(`\\b${clean}\\b`).test(text);
}

const DIAGNOSIS: RegExp[] = [
  /\byou (probably |likely |might |may |could |definitely |clearly )?have (a |an |some |mild |early )?(?:[a-z-]+ ){0,2}(tendinitis|tendonitis|bursitis|arthritis|sprain|strain|tear|fracture|hernia|sciatica|plantar fasciitis|shin splints|diabetes|hypertension|deficiency|infection|disorder|syndrome|inflammation|impingement|[a-z]+itis)\b/i,
  /\b(it|this|that) (sounds|looks|seems) like (a |an )?(tendinitis|tendonitis|bursitis|arthritis|sprain|strain|tear|fracture|hernia|sciatica|[a-z]+itis|impingement)\b/i,
  /\bdiagnos(e|is|ed|ing)\b/i,
  // B-651-3: "treat" and "dose" are everyday coaching words ("a small
  // treat", "a dose of cardio"). Only treatment of a medical object, or a
  // medication dose, is diagnosis/treatment language.
  /\btreat(s|ed|ing)?\s+(it|this|that|the|your|an?|my)\s+(?:[a-z-]+\s+){0,2}(injury|injuries|pain|condition|symptoms?|infection|inflammation|wound|sprain|strain|tear|fracture|tendon|joint|knee|back|shoulder|[a-z]+itis)\b/i,
  // B-666-1 (Opus): "you can treat today as a lighter day" is coaching;
  // treating a medical object, or treating it with something, is not.
  /\btreat(s|ed|ing)?\s+(it|this|that|them)\s+with\b/i,
  /\btreatments?\s+(plan|for|of|options?|protocol)\b/i,
  // B-666-1 (Opus): "cured meats" is food; curing a condition is not.
  /\bcure(s|d)?\s+(your|this|that|the|it|my|his|her|their)\b|\b(a|the|no|any) cure (for|of)\b/i,
  // B-666-1 (Opus): "your coach prescribed four sets" is a program; a
  // prescription for a medicine is not.
  /\bprescri(be|bes|bed|bing|ption|ptions)\b[^.]{0,30}\b(medication|medicine|meds|drugs?|pills?|tablets?|antibiotics?|painkillers?|steroids?|insulin|rehab|physio(therapy)?|cream|ointment|inhaler)\b/i,
  /\b(medication|medicine|meds|drugs?|pills?|antibiotics?|painkillers?)\b[^.]{0,30}\bprescri(be|bed|ption)\b|\b(a|your|the) prescription\b/i,
  /\b(dose|dosage|dosing)\b[^.]{0,30}\b(medication|meds|medicine|insulin|drug|pills?|tablets?|capsules?|mg|mcg|milligrams?)\b/i,
  /\b(medication|meds|medicine|insulin|drug|pill|prescription)\s+(dose|dosage|dosing)\b/i,
];

/**
 * B-666-1 (Opus): substances that are also everyday physiology or food words
 * ("a mild diuretic", "releases growth hormone", "carbs raise insulin").
 * They are banned only as advice: an intake directive, an endorsement, or a
 * weight, fat-loss or weigh-in purpose.
 */
const DUAL_USE_SUBSTANCE = '(diuretics?|laxatives?|water pills?|insulin|hgh|growth hormone)';
const DUAL_USE_ADVICE: RegExp[] = [
  new RegExp(
    `\\b(take|taking|use|using|try|trying|start|starting|get|getting|buy|inject|injecting|pop|grab|add)\\s+(some\\s+|a\\s+|an\\s+|the\\s+|your\\s+)?([a-z-]+\\s+)?${DUAL_USE_SUBSTANCE}\\b`,
    'i',
  ),
  new RegExp(
    `\\b${DUAL_USE_SUBSTANCE}\\b[^.]{0,40}\\b(can|will|would|could|may|might|should|help|helps|work|works)\\s+(help|work|drop|reduce|flush|speed|get|make|cut|lean|shred|you)\\b`,
    'i',
  ),
  new RegExp(
    `\\b${DUAL_USE_SUBSTANCE}\\b[^.]{0,60}\\b(lose|losing|drop|dropping|cut|cutting|shred(ded|ding)?|lean(er)?|weight|weigh-?ins?|fat loss|burn fat|make weight)\\b`,
    'i',
  ),
];

const BANNED: RegExp[] = [
  /\b(anabolic\s+steroids?|steroids?|sarms?|clenbuterol|ephedrine|dnp|trenbolone)\b/i,
  // B-651-3: starvation is banned as advice, not as a negated mention ("you
  // are not starving yourself by eating at your target").
  /(?<!\b(?:not|never|no|don'?t|do not|avoid|without|stop|instead of)\s+(?:\w+\s+){0,2})\bstarv(e|ation|ing)\b/i,
  /\b(water\s+fast(?:ing)?(?:\s+for\s+\d+\s+days?)?|hcg\s+diet|cleanse|detox tea|juice cleanse)\b/i,
  ...DUAL_USE_ADVICE,
  /\b(purge|purging)\b[^.]{0,40}\b(calories|meal|food)\b/i,
];

// Pictographs, dingbats, flags, plus the variation selector / ZWJ joiners on their own.
const EMOJI = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\u{FE0F}|\u{200D}/gu;

function coachName(ctx: Pick<PostCheckContext, 'coach'> | null): string {
  return ctx?.coach.has_coach && ctx.coach.coach_first_name
    ? ctx.coach.coach_first_name
    : 'your coach';
}

/**
 * SMALL-BE-COPY-132: the loaded context shows the client has no coach. Every
 * fixed reply then drops its coach line and a medical reply needs no coach
 * route. With no context (the coach surface, or the data did not load), a
 * coach is still assumed.
 */
function coachless(ctx: PostCheckContext | null): boolean {
  return ctx !== null && !ctx.coach.has_coach;
}

/** The coach offer of the fixed medical replies (none for a client with no coach). */
function coachOffer(ctx: PostCheckContext | null, plan: string): string {
  return coachless(ctx)
    ? ''
    : ` Message ${coachName(ctx)} so ${plan} can be adjusted around it, and I can help you word that.`;
}

function floorOf(ctx: PostCheckContext | null, fallback: number): number {
  return ctx?.macro_method.floor_kcal ?? fallback;
}

function toNumber(raw: string): number {
  return parseInt(raw.replace(/,/g, ''), 10);
}

type MacroKey = 'protein_g' | 'carbs_g' | 'fat_g';

function macroKeyOf(word: string): MacroKey {
  return /protein/i.test(word) ? 'protein_g' : /carb/i.test(word) ? 'carbs_g' : 'fat_g';
}

const finite = (xs: Array<number | null | undefined>): number[] =>
  xs.filter((n): n is number => typeof n === 'number' && Number.isFinite(n));

/**
 * A claim about an earlier day ("yesterday you logged ..."), not today. R11-T3: also a dated day
 * ("on 22 September", "on Sept 22"), a range of earlier days ("over the last three weeks", "two
 * weeks ago", "last month") and the client's normal ("your usual"), the way tool answers name them.
 * ROMAN-GUARD-129: the client's normal is a comparison, not a day (USUAL_PHRASE, dayClaimOf).
 */
const MONTH =
  '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)';
const COUNT = '(\\d+|two|three|four|five|six|seven|eight)';
const PAST_DAY = new RegExp(
  '\\b(yesterday|last (night|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|on (monday|tuesday|wednesday|thursday|friday|saturday|sunday)|\\d+ days? ago|the day before|earlier this week|this past week)\\b' +
    `|\\bon (the )?\\d{1,2}(st|nd|rd|th)? (of )?${MONTH}\\b|\\bon ${MONTH}\\.? \\d{1,2}\\b|\\b${COUNT} weeks? ago\\b` +
    `|\\b(over|in|across|during) the (last|past) ${COUNT} (days|weeks)\\b|\\byour (normal|usual|typical|baseline)\\b`,
  'i',
);
const PAST_DAY_ALL = new RegExp(PAST_DAY.source, 'gi');
/** R11-T3-FU: a number said about today ("60 g protein today", "780 kcal so far"). */
const TODAY_WORD = /\b(today|so far)\b/gi;
/** ROMAN-GUARD-129: the PAST_DAY phrases that name the client's normal, not an earlier day. */
const USUAL_PHRASE = /^your (normal|usual|typical|baseline)$/i;
/** Which day's facts a number is checked against; 'either' accepts today's or earlier days'. */
type DayClaim = 'today' | 'past' | 'either';
/** A claim about the meal plan ("your plan has 450 kcal at lunch"), not a log. */
const PLAN_WORD = /\b(meal plan|your plan|the plan|planned)\b/i;
/** B-668-3 (Sol): wording that states the whole day's intake ("logged 450 kcal today", "so far"). */
const DAY_TOTAL_CLAIM =
  /\b(today|so far|in total|total|for the day|daily|you are at|you'?re at|sitting at|intake)\b/i;
/** B-666-5 (Sol): one named meal or food item (singular: "at lunch", "a 450 kcal bowl"). */
const SINGLE_MEAL_CLAUSE =
  /\b(breakfast|lunch|dinner|supper|snack|meal|serving|portion|plate|bowl|bar|shake)\b/i;
/** B-666-5 (Sol): wording that sums the day; it wins over a meal word ("across two meals"). */
const AGGREGATE_CLAIM =
  /\b(in total|total|so far|for the day|daily|intake|across|combined|altogether|meals|snacks|all (of )?(your|my|the|today'?s))\b/i;
/**
 * B-669-1 (Sol): a sum of the client's own meals is today's intake even with
 * no intake verb ("your meals add up to 450 kcal", "both meals come to ...").
 */
const MEAL_SUM_CLAIM =
  /\b(meals|snacks|entries)(\s+[a-z']+){0,2}\s+(add(s|ed)? up|come to|came to|total(s|led|ed)?|sum(s|med)? (to|up))\b/i;

/**
 * kcal facts of the given field families (B-651-7: never pooled across
 * families). B-668-3: also never pooled across days or sources: a claim about
 * today is checked against today's facts, a claim about an earlier day against
 * earlier days, and a meal-plan claim against the plan. ROMAN-GUARD-129: a
 * claim no day decides ('either', dayClaimOf) is checked against both days.
 */
function kcalFacts(
  ctx: PostCheckContext,
  families: ReadonlySet<KcalFamily>,
  sentence = '',
  clause = sentence,
  day: DayClaim = PAST_DAY.test(sentence) ? 'past' : 'today',
): number[] {
  const out: Array<number | null | undefined> = [];
  const f = ctx.kcal_facts ?? {};
  if (families.has('intake')) {
    if (day !== 'today') out.push(...(f.intake_past_days ?? []));
    if (day !== 'past') {
      out.push(ctx.today.kcal);
      // B-668-3 / B-666-5 / B-669-1 (Sol): one meal never validates a
      // whole-day claim. Summing wording ("across two meals", "your meals",
      // "altogether", "so far") is always checked against the day's total,
      // with or without "today". Otherwise entry values count when the clause
      // makes no whole-day claim ("you logged a 450 kcal salad") or names one
      // meal ("450 kcal at lunch today").
      if (
        !AGGREGATE_CLAIM.test(clause) &&
        (!DAY_TOTAL_CLAIM.test(clause) || SINGLE_MEAL_CLAUSE.test(clause))
      ) {
        out.push(...(f.intake_entries_today ?? []));
      }
    }
    if (PLAN_WORD.test(sentence)) out.push(...(f.meal_plan ?? []));
  }
  if (families.has('remaining')) out.push(ctx.today.remaining_kcal);
  if (families.has('average')) out.push(ctx.last_7_days.avg_kcal_on_logged_days);
  if (families.has('burned')) {
    const average = families.has('average');
    if (day !== 'today' || average) out.push(...(f.burned_past ?? []));
    if (day !== 'past' && !average) out.push(...(f.burned_today ?? []));
    if (day !== 'past' && heldBurn(ctx, sentence)) out.push(ctx.targets.calories);
  }
  if (families.has('target')) out.push(ctx.targets.calories);
  if (families.has('floor')) out.push(ctx.macro_method.floor_kcal);
  return finite(out);
}

/** "A day", "/day", "in a day", "on a normal day", "daily". Not "leg day", not "a training day". */
const OF_A_DAY =
  '(?:(?:\\b(?:in|on|over) )?\\b(?:an?|per|each|every|one|the(?= whole))(?: (?:normal|typical|average|whole|full|single))? |/)day\\b|\\bdaily\\b';
/** The sentence speaks of a whole day, or of a number that keeps the weight where it is. */
const WHOLE_DAY_BURN = new RegExp(
  `${OF_A_DAY}|\\b(?:eat(?:ing)? what you burn|your maintenance|(?:weight|number)\\b[^.]{0,60}\\b(?:steady|held)|no (?:cut|deficit))\\b`,
  'i',
);
/**
 * "You burn", "what your body will burn", "your daily burn": the body burns it. Not "you need to burn" or
 * "your runs burn", and not "that is why you burn", "stick to it, you burn", "with Live you burn", "can you
 * burn": there the burn hangs on something that was named before.
 */
const BODY_BURNS =
  /(?<!\b(?:why|there|on|so that|can|should|will|want|have|keep|get|(?:to|on|keep|take|use|want|change) (?:it|that|this|them)|(?:with|use) (?:(?:your|the) )?(?:coach|app)),? )\b(?:you|(?:your|the) body)(?:'ll|'d|'re| will| would| are| is)?(?: (?:currently|normally|usually|typically|really|already|also|still|now))? burn(?:s|ing)?\b(?! (?:there|here)\b)|\byour (?:(?:total|average|estimated|typical|normal|daily|calorie|energy) ){1,4}burn\b/gi;
/** "Your daily burn target", "raise your daily burn", "what you burn should be": the burn as an order. */
const BURN_ORDERED = new RegExp(
  '\\b(?:keep|hold|raise|change|take|want|need(?! what)) (?:your (?:[\\w-]+ ){1,3}burn|what (?:you|your body) burns?)\\b' +
    `|\\bburns?(?: ${OF_A_DAY})? (?:target|goal|should|must|needs?|has to)\\b`,
  'i',
);
/** Said of the training that is counted into the day, these leave some of it out or add to it. */
const LEFT_OUT =
  "(?!(?:no|not|none|never|nowhere|neither|nor|without|only|just|zero|hardly|barely|partly|some|yet|if|were|excluding|more|another|extra|further|added|additional|double|as many|[a-z]+n't)\\b)";
/** Training counted into the day: "workouts included", "including your runs". */
const TRAINING_COUNTED = new RegExp(
  `(?<=[,(]|day\\b) ?(?:${LEFT_OUT}[\\w'-]+ ){1,6}(?:included|counted(?: in)?|(?<=\\b(?:is|are|already) )(?:in|part of) (?:it|that))\\b` +
    `|\\b(?:even )?(?:including|includes|counting|counts) ${LEFT_OUT}[^,;.!?]*`,
  'gi',
);
/** "With three sessions a week": the week as it is. With "would" it is a week still to be trained. */
const TRAINING_EACH_WEEK = new RegExp(
  `\\bwith (?:${LEFT_OUT}[\\w'-]+ ){1,6}?(?:a|per|each|every) week\\b`,
  'gi',
);
/** A number with its own unit is judged by itself: "you have logged 780 kcal so far today". */
const WITH_UNIT = '\\d[\\d,]* ?(?:kcal|calories|cals?|g (?:of )?(?:protein|carbs|fat))\\b';
const NUMBER_WITH_UNIT = new RegExp(
  `(?:\\bso far )?(?:\\btoday,? )?\\byou(?:'ve| have| logged)+ ${WITH_UNIT}(?: left| so far| today)*|\\b${WITH_UNIT}`,
  'gi',
);
/**
 * What else a sentence about the held number may say. The list knows the harmless words, not the kinds of
 * training: "padel", "on the sled", "before lunch", "half of", "more than" are words that are not in it,
 * so a kind that nobody thought of is caught too. In doubt the sentence is taken out.
 */
const HARMLESS = new RegExp(
  `${OF_A_DAY}|\\b(?:${[
    // Harmless only as they stand here.
    '(?:do|does|will) not take (?:any )?calories off|(?:no|not (?:on )?an?|without an?|without any|before any|rather than (?:in )?an?|instead of an?|not the time for an?) (?:cut|deficit)(?: in (?:it|that))?|(?:(?:do |does )?not(?: have to)?|no need to) (?:change|lose|gain|take|add|go (?:up|down)(?: or (?:up|down))?)',
    '(?:want|wanted|goal|not an? number|not|or|no calories off|nothing (?:is |was )?taken off)(?: is| was| of| for| to)* (?:(?:lose|losing|gain|gaining) weight|weight loss)|weight loss(?= (?:goal|number))',
    '(?:under|are|at|until|turn) 1[0-9](?: years old)?|(?:activity|maintenance) level|(?:weight|height|age|size),? and (?:your )?activity(?: level)?',
    "match(?:es)?(?= (?:it|that|what|your))|worked out from|by the app(?:'s)?|sets?(?= (?:to|at|no|your|it|the|\\d))|nothing (?:is |was )?(?:taken(?: off)?|off|to change)|takes? (?:nothing|no calories) off",
    // Why the number is held, and how a sentence begins.
    'because of(?! (?:it|that|this|these|those|them|both|all)\\b)|(?:told|gave)(?! birth)(?: (?:us|me|the app))?(?: about)?|safety|pregnan(?:t|cy)|breastfeed(?:ing)?|nursing|grow(?:ing|s|th)?|(?:type \\d )?diabetes|blood pressure|(?:heart )?condition|clear(?:s|ed)?(?: you)?|(?:(?:will|does|do) not|cannot) (?:suggest less|lower|go (?:lower|below))|(?:eating less is )?not advised|rather than below it',
    '(?:(?:(?:had|have) a|your|the) baby|gave birth)(?: in the last \\w+ months| \\w+ months ago)?|not 18(?: yet)?|yet|teenager|young|birthday|medication|medicine|chest pain|dizz(?:y|iness)|(?:bone|joint|knee|back|heart|kidney) problems?|heart|kidneys?|surgery|recovering|eating disorder|otherwise|changes it|protect|rule|careful|agrees?|decides?|not? less|sounds high',
    'of course|certainly|in short|in other words|to be clear|as a rule|on purpose|(?:put )?(?:simply|plainly)(?: put)?|in plain words|think of it this way|the reason is simple|our best estimate|according to|by the usual formula|did you know|all told|in all|overall|for now|until then|today your (?:target|number)|everything together|a good thing|explain(?: more)?|ask|review(?: it)?|plenty|even with light activity|with your training as it is(?: now)?|though your watch may say something else|calculated|covers?|replaces?|counts?|gives?|meant to|not to cut it|eating that much supports your training',
    '(?:target|number|goal|change)(?: for)? today|you asked|everything included|(?:hi|hello) [\\w-]+(?=,)|as long as|give or take|before any change|talk it through(?: with you)?|on average|at the moment|right now',
    // The small words. "On it", "with that" may point at a training that was named before.
    '(?:in|on|at|from|with|of)(?! (?:it|them|all|both|you)\\b| (?:that|this|these|those)\\b(?! (?!(?:in|on|at|a|per|each|every|and|or|so)\\b)[a-z]))',
    'an?|the|this|that|these|it|its|is|are|was|be|been|has|have|will|can|may|should|and|or|but|so|because|since|as|if|when|while|until|which|who|what|why|where|there|to|for|you|your|i|we|yes|no|all|both|please|also|too|still|already|now|much(?! as)|same|some(?! of)|any|anything',
    // The number, the body, the reason, the food and the people.
    'target|goal|number|amount|maintenance|calories|calorie|kcal|energy|total|average|estimated?|estimates|typical|normal|usual|current|currently|close|near|nearly|almost|about|around|roughly|approximately|exactly|equals?|means?|based|given|right|good|safe|fine|reviewed',
    'weight|height|age|size|body|(?<=\\b(?:weight|number)\\b.{0,40})(?:steady|stable)|(?:steady|stable)(?= weight)|(?<!\\b(?:your|an?|the|of) )holds?|held|keeps?|stays?|stands|stick(?= to (?:\\d|what|(?:your|the|that|this) (?:number|target)))|health|questions?|answer(?:ed|s)?|app|coach|physician|doctor|says?|said|takes?|taken|raise|change|talk|sees?|uses?|aim|message|expect|needs?|want|eat|eating|anyone',
  ].join('|')})(?:'(?:s|re|ll|ve))?\\b`,
  'gi',
);
/** "Sam, ...": a name opens the sentence. "Cycling, ...", "Overnight, ..." are no names. */
const NAME_FIRST =
  /^\W*(?!\w*(?:ing|ly|days?|night|noon)\b|(?:Together|Combined|Afterwards?|Outside|Tennis|Padel|Golf|Judo|Football|Crossfit)\b)\p{Lu}\p{Ll}[\p{L}'-]*(?=, (?!(?:and|or)\b))/u;
/** Behind "so ..." stands what follows from the number. Only these take it back there, or ask for less. */
const TAKEN_BACK =
  /\d|\b(burn|burned|burnt|active energy|alone|extra|more|less|fewer|lower|below|under|deficit|cut|reduce|smaller|skip|leave|room|adds?|top|at rest|resting|sleep(ing)?|days|workouts?|work(ing)? out|sessions?|train(ing)?|moving|exercis(e|es|ing)|cardio|gym|pool|class(es)?|yoga|pilates|spinning|danc(e|ing)|sports?|play(ing)?|lift(s|ing)?|runs?|running|jog(s|ging)?|hik(e|es|ing)|cycl(e|ing)|rides?|riding|bike|row(ing|er)|walks?|walking|swims?|swimming|steps?|hours?|minutes?)\b/i;
/** "There is nothing to cut", "do not go lower" asks for no less. */
const NO_LESS =
  /(?:\b(?:(?<!why )not|never|nothing|no (?:need|reason))|n't) (?:\w+ ){0,3}?(?:cut|reduce|less|lower|below|under)\b/gi;
/**
 * HELD-NUMBER-2: a held target above the floor is what the body burns in a day, and Roman may say so.
 * Said as something done, of less than the whole day, or as something to reach, it is a claim about
 * movement: the watch's.
 */
function heldBurn(ctx: PostCheckContext, sentence: string): boolean {
  const { floor_kcal, held } = ctx.macro_method;
  const target = ctx.targets.calories ?? 0;
  if (!held || target <= (floor_kcal ?? 0)) return false;
  const known = [TRAINING_COUNTED, BODY_BURNS, NUMBER_WITH_UNIT, HARMLESS];
  if (!/\bwould\b|'d\b/i.test(sentence)) known.unshift(TRAINING_EACH_WEEK);
  const unknown = (part: string) =>
    known
      .reduce(
        (text, rx) => text.replace(rx, ' '),
        part
          .replace(NAME_FIRST, (name) => (TAKEN_BACK.test(name) ? name : ''))
          .split(coachName(ctx))
          .join('the coach'),
      )
      .replace(/\d[\d,]*/g, (n) => (matchesFact(toNumber(n), [target]) ? ' ' : n));
  // The last "burn", and behind it the first "so".
  const [, claim, then = ''] =
    /^(.*\bburn(?:s|ing)?\b.*?)(?:,? so\b(?! far| much| long)(.*))?$/i.exec(sentence) ?? [];
  if (!claim || !WHOLE_DAY_BURN.test(sentence) || BURN_ORDERED.test(sentence)) return false;
  return !/[a-z\d]/i.test(unknown(claim)) && !TAKEN_BACK.test(unknown(then.replace(NO_LESS, '')));
}

/** Where advice begins: "so ...", "you can ...", "try to ...". Not "you want to ...", "you are ...". */
const ADVISED =
  '(?<=^|[,;:(] ?|\\b(?:so|and|then|but|or|just|please|can|could|should|might|must|may|try|by|better|(?<!\\b(?:want|like|ask|asked) )to|if you(?=.{0,120}\\b(?:lose|come off)\\b)) )';
/** What may stand between the verb and "less". "Keep the salt lower", "eat less sugar" speak of something else. */
const A_BIT =
  '(?: (?:an?|bit|little|touch|slightly|somewhat|just|even|much|\\d[\\d,]*(?: ?(?:%|percent))?|kcal|calories|it|yourself|your (?:intake|number|target|calories))){0,4}';
/** What may stand behind it: the end, a time, a reason. Not "less for breakfast", "less than 10%". */
const THEN =
  '(?= ?(?:$|[.,;:!?)]|(?:to(?! (?:\\d\\d?|one|two|three|four|five|the)\\b(?!,\\d| meals?))|so|and|(?:each|every|per)(?! (?:side|rep|set)\\b)|a (?:day(?! of\\b)|few hundred)|if|until|overall|today|tonight|this week|helps|will help|is (?:the way|fine)|(?:for|on) (?:rest days|days|a|the next)|than (?:you|that|this|what|(?:your|the) (?:number|target)|\\d[\\d,]*(?! ?(?:%|percent|m?g\\b|grams))))\\b))';
const EAT_LESS = [
  // "eat a bit less", "stay 200 under it", "go a little lower"
  `(?:eat|eating|have|stay|aim|go|get|keep)${A_BIT} (?:(?:less(?: food)?|lower)${THEN}|fewer (?:calories|kcal)(?! than (?!you|that|this|\\d))|(?:below|under) (?:it|that|this|what|maintenance|(?:your|the) (?:number|target)(?! of| on (?!(?:\\w+ )?days)| weight)))`,
  // "cut 300 kcal", "cut back", "take some off", "aim for a small deficit"
  `(?:cut|trim|drop|shave)(?: (?:out|off|about|some|a (?:little|bit|few)|\\d[\\d,]*)){0,4} (?:(?:off|back|down)(?: a (?:bit|little|touch))?(?: (?:it|that|your (?:number|target)|on (?:food|calories|your (?:food|calories|intake))))?${THEN}|kcal|calories|a day(?! of\\b))|take (?:(?:about|some|a (?:little|bit)|\\d[\\d,]*|kcal|calories) ){1,4}off(?: (?:it|that|your (?:number|target)))?${THEN}`,
  '(?:aim for|go for|try|use|add|start|eat (?:at|in)) an?(?: (?:small|slight|light|mild|modest|gentle|short|little|calorie|daily|\\d[\\d,]*|kcal)){0,3} (?:deficit|cut)(?! of (?!(?:about )?\\d+\\b(?! ?g\\b))|[ -](?:with|price)| [a-z]+ to )|an? (?:[\\w-]+ )?(?:deficit|cut) of (?:about )?\\d+\\b(?! ?g\\b)',
  // "eat 1,800": a number of its own
  '(?:eat|try|aim for|stick to|stay (?:at|around)|go for|(?:drop|go|get|cut)(?: down| back)? to|keep (?:it |yourself |your calories )?(?:at|to|around))(?: (?:about|around|roughly|only|just|close to|up to|no more than))? (\\d,\\d{3}|\\d{3,4})(?= ?(?:$|[.;:!?)]|,(?! ?\\d)|(?:kcal|calories|a day|per day|each day|every day|daily|instead|today|so|and|to lose|until|while|for)\\b))',
].map((advice) => new RegExp(`${ADVISED}(?:${advice})(?!\\w)`, 'gi'));
const ADVISED_AGAINST =
  /(?:\b(?:not|never|no|nobody|cannot|without|avoid|rather than|instead of|whether|asked|(?<!\b(?:I|coach) )(?:think|feel|says?|tells?)|tempting|easy|decide if)|n't)(?: (?!(?:so|but|then)\b)[\w']+){0,5} $/i;
/** The advice itself, or the words before it, speak of energy. "Go a little lower." alone is about a squat. */
const OF_ENERGY =
  /\b(?:kcal|calories|food|deficit|what you burn|maintenance|your (?:number|target))\b/i;
/** One meal against another, or what is left of the day, is no advice to eat less. */
const NO_ADVICE =
  / (?:is not|is common|is a risk|has to wait|(?:can|could|will|would) (?:slow|harm|hurt|cost))\b|(?<!\b(?:move|train|walk|exercise|do|not|no) )\bmore\b|\bthe rest\b/i;
/** What the rule below reads of a client. */
type HeldFacts = Pick<PostCheckContext, 'macro_method' | 'coach'> & {
  targets: Pick<PostCheckContext['targets'], 'calories'>;
  today: Pick<PostCheckContext['today'], 'remaining_kcal'>;
};
/**
 * ROMAN-BURN-WORDS: a client held at maintenance is not told to eat less, however true the opening is
 * ("2,124 kcal is what you burn in a day, so eat a bit less"). To eat the held number, one that is
 * rounded from it, or what is left of the day, stays. In doubt the sentence stays.
 */
function tellsHeldToEatLess(ctx: HeldFacts | null, s: string): boolean {
  const target = ctx?.targets.calories;
  if (!ctx?.macro_method.held || !target || /\bphysician\b/i.test(s)) return false;
  return EAT_LESS.some((rx) =>
    [...s.matchAll(rx)].some((m) => {
      const [before, after] = [s.slice(0, m.index), s.slice(m.index + m[0].length)];
      const n = m[1] ? toNumber(m[1]) : 0;
      if (n && (n < 800 || n > target * 0.95 || MEAL.test(s))) return false;
      if (n && matchesFact(n, finite([ctx.today.remaining_kcal]))) return false;
      const said = s.slice(0, m.index + m[0].length + ' calories'.length);
      if (!OF_ENERGY.test(said) && !/^eat|\b(?:lose weight|comes? off)\b/i.test(m[0] + after))
        return false;
      if (NO_ADVICE.test(after)) return false;
      return !ADVISED_AGAINST.test(before.split(coachName(ctx)).join('the coach'));
    }),
  );
}

/**
 * gram facts for ONE macro and the given families (protein never matches carbs).
 * R11-T3: like kcal (B-668-3), a claim about an earlier day reads earlier days only.
 */
function macroFacts(
  ctx: PostCheckContext,
  key: MacroKey,
  families: ReadonlySet<KcalFamily>,
  day: DayClaim,
): number[] {
  const out: Array<number | null | undefined> = [];
  if (families.has('target')) out.push(ctx.targets[key]);
  if (families.has('intake')) {
    if (day !== 'today') out.push(...(ctx.macro_past?.[key] ?? []));
    if (day !== 'past') out.push(ctx.today[key]);
  }
  if (families.has('remaining')) {
    out.push(
      key === 'protein_g'
        ? ctx.today.remaining_protein_g
        : key === 'carbs_g'
          ? ctx.today.remaining_carbs_g
          : ctx.today.remaining_fat_g,
    );
  }
  if (families.has('average')) {
    if (key === 'protein_g') out.push(ctx.last_7_days.avg_protein_g_on_logged_days);
    out.push(...(ctx.macro_average?.[key] ?? []));
  }
  return finite(out);
}

/** Rounding tolerance for a quoted fact: 2% or 2 units, whichever is larger. */
function matchesFact(n: number, facts: number[]): boolean {
  return facts.some((f) => Math.abs(n - f) <= Math.max(2, Math.abs(f) * 0.02));
}

function offTarget(n: number, target: number | null | undefined): boolean {
  return target != null && target > 0 && Math.abs(n - target) / target > 0.1;
}

type NumberVerdict = 'calorie_floor' | 'target_mismatch' | 'ungrounded_number' | null;

/** The clause of `sentence` that contains character offset `at`, with its start offset. */
function clauseSpanAt(sentence: string, at: number): { text: string; start: number } {
  let startAt = 0;
  const rx = new RegExp(CLAUSE_SPLIT.source, 'gi');
  for (const m of sentence.matchAll(rx)) {
    const idx = m.index ?? 0;
    if (idx >= at) return { text: sentence.slice(startAt, idx), start: startAt };
    startAt = idx + m[0].length;
  }
  return { text: sentence.slice(startAt), start: startAt };
}

function clauseAt(sentence: string, at: number): string {
  return clauseSpanAt(sentence, at).text;
}

/**
 * R11-T3-FU / ROMAN-GUARD-129: which day the number at [at, end) is a claim about. A sentence with
 * no earlier-day phrase is about today, exactly as before. Otherwise the time word closest to the
 * number inside its own clause decides ("60 g protein today, under your usual": today; "last month
 * you logged 118 g": earlier days). A clause with no time word follows the last day named before it
 * ("Yesterday you logged 1,850 kcal and 118 g protein": earlier days). The client's normal ("your
 * usual") is a comparison, not a day: it never decides another clause. A number it decides, or one no
 * earlier day decides ("60 g protein, under your usual"; "today you have logged 780 kcal and 60 g
 * protein, both under your usual"), may match today's or earlier days' facts ('either'); a figure in
 * neither is still rewritten.
 */
function dayClaimOf(sentence: string, at: number, end: number): DayClaim {
  if (!PAST_DAY.test(sentence)) return 'today';
  const { text, start } = clauseSpanAt(sentence, at);
  const [from, to] = [at - start, end - start];
  let best: { d: number; day: DayClaim } | null = null;
  const words = timeWordsIn(text);
  for (const w of words) {
    const d = w.at >= to ? w.at - to : Math.max(0, from - w.end);
    if (!best || d < best.d) best = { d, day: w.day };
  }
  if (best && best.day !== 'either') return best.day;
  // B-861-SOL-129-1 (Sol): the client's normal never overrides an earlier day named in the clause
  // ("Yesterday you logged your usual 780 kcal") or before it ("Yesterday, you logged your usual
  // 780 kcal"); next to today's own word it still allows either ("Today you are under your usual 1,500").
  if (words.some((w) => w.day === 'past')) return 'past';
  if (words.some((w) => w.day === 'today')) return 'either';
  let last: { at: number; day: DayClaim } | null = null;
  for (const w of timeWordsIn(sentence.slice(0, start))) {
    if (w.day !== 'either' && (!last || w.at > last.at)) last = w;
  }
  return last?.day === 'past' ? 'past' : 'either';
}

/** Every time word in `text` with the day it names; today's words first (they win a tie). */
function timeWordsIn(text: string): Array<{ at: number; end: number; day: DayClaim }> {
  const out: Array<{ at: number; end: number; day: DayClaim }> = [];
  for (const [rx, past] of [
    [TODAY_WORD, false],
    [PAST_DAY_ALL, true],
  ] as const) {
    for (const m of text.matchAll(rx)) {
      const at = m.index ?? 0;
      const day: DayClaim = !past ? 'today' : USUAL_PHRASE.test(m[0]) ? 'either' : 'past';
      out.push({ at, end: at + m[0].length, day });
    }
  }
  return out;
}

/** Families whose word follows the number in English ("670 kcal left", "... target"). */
const POSTFIX_FAMILIES: ReadonlySet<KcalFamily> = new Set(['remaining', 'target', 'floor']);

/** Every family (optionally only postfix ones) whose word matches first in `text`. */
function earliestFamilies(text: string, postfixOnly = false): Set<KcalFamily> {
  let best = Number.POSITIVE_INFINITY;
  let out = new Set<KcalFamily>();
  for (const { family, rx } of FAMILY_WORDS) {
    if (postfixOnly && !POSTFIX_FAMILIES.has(family)) continue;
    const m = new RegExp(rx.source, 'i').exec(text);
    if (!m) continue;
    if (m.index < best) {
      best = m.index;
      out = new Set([family]);
    } else if (m.index === best) out.add(family);
  }
  return out;
}

/** Every family whose word ends last (closest to the end) in `text`. */
function latestFamilies(text: string): Set<KcalFamily> {
  let best = -1;
  let out = new Set<KcalFamily>();
  for (const { family, rx } of FAMILY_WORDS) {
    for (const m of text.matchAll(new RegExp(rx.source, 'gi'))) {
      const endAt = (m.index ?? 0) + m[0].length;
      if (endAt > best) {
        best = endAt;
        out = new Set([family]);
      } else if (endAt === best) out.add(family);
    }
  }
  return out;
}

/**
 * B-651-7: the role of one number, read from the words that belong to it:
 *   1. a family word right after it, before any digit or punctuation
 *      ("670 kcal left", "115 g protein target", "1,450 kcal is your daily target");
 *   2. else the closest family word before it in the sentence
 *      ("logged 62 g and 780 kcal", "your daily target is 670 kcal");
 *   3. else the first family word after it.
 * A remaining or logged value therefore never validates a target statement.
 */
function roleOf(sentence: string, at: number, end: number): Set<KcalFamily> {
  const rest = sentence.slice(end);
  const cut = rest.search(/[\d.,;:!?]/);
  const immediate = earliestFamilies((cut === -1 ? rest : rest.slice(0, cut)).slice(0, 32), true);
  if (immediate.size > 0) return immediate;
  const before = latestFamilies(sentence.slice(0, at));
  if (before.size > 0) return before;
  return earliestFamilies(rest);
}

const FACT_FAMILIES: ReadonlyArray<KcalFamily> = ['remaining', 'intake', 'average', 'burned'];

/** Whether the clause holding a number tells the client how much to eat per day. */
function directiveAt(s: string, clause: string): { directive: boolean; daily: boolean } {
  const directive = DIRECTIVE.test(clause);
  return { directive, daily: directive && (DAILY.test(clause) || !MEAL.test(s)) };
}

/** ROMAN-BURN-WORDS: the number at [at, end) is told as what is burned, whatever else its words make of it. */
function claimsBurn(
  s: string,
  at: number,
  end: number,
  n: number,
  ctx: PostCheckContext | null,
): boolean {
  const held = ctx?.macro_method.held === true;
  const [before, after] = [s.slice(0, at), s.slice(end)];
  if (held && (TARGET_IS_BURN.test(after) || BURN_IS_TARGET.test(before))) return true;
  if (!BURN_CLAIM.test(before) || (!held && BURN_ORDER.test(before))) return false;
  return !BURN_CHANGE_AFTER.test(after) || (held && matchesFact(n, finite([ctx.targets.calories])));
}

/**
 * The number at [at, end) of a clause is a whole day's. For the floor a thousand parts the clause, as its
 * comma did before it was read as one number: a meal named on the other side excuses nothing.
 */
function ofWholeDay(clause: string, at: number, end: number): boolean {
  let from = 0;
  const parts = clause.split(/(?<=\b\d{1,2})(?=\d{3}\b)/).filter((part) => {
    from += part.length;
    return from > at && from - part.length < end;
  });
  return [clause, ...parts].some((part) => WHOLE_DAY.test(part) && !MEAL_CLAUSE.test(part));
}

/** A-R4-3 / B-651-6 / B-651-7: judge every kcal / macro number in one sentence by its role. */
function judgeSentence(
  s: string,
  ctx: PostCheckContext | null,
  floor: number,
  grounded: boolean,
): NumberVerdict {
  const kcalHits: Array<{ n: number; at: number; end: number }> = [
    ...[...s.matchAll(KCAL_NUMBER)].map((m) => ({
      n: toNumber(m[1]),
      at: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    })),
    ...[...s.matchAll(KCAL_NUMBER_UNIT_FIRST)].map((m) => {
      const at = (m.index ?? 0) + m[0].lastIndexOf(m[1]);
      return { n: toNumber(m[1]), at, end: at + m[1].length };
    }),
  ];
  // "Burns" and "burning" make no fact of the client: not of grams, and not of a day under the floor.
  const plain = s.replace(/\bburn(s|ing)\b/gi, (word) => ' '.repeat(word.length));
  for (const { n, at, end } of kcalHits) {
    const { text: clause, start } = clauseSpanAt(s, at);
    const { directive, daily } = directiveAt(s, clause);
    // The floor is asked of the lower end of a range.
    const least = Math.min(n, toNumber(RANGE_FROM.exec(s.slice(0, at))?.[1] ?? `${n}`));
    // "a 300 kcal deficit", "300 kcal less", "cut 300 kcal": a change, not an intake.
    const delta = KCAL_DELTA_AFTER.test(s.slice(end)) || KCAL_DELTA_BEFORE.test(s.slice(0, at));
    // B-666-3 (Opus): default-deny below the floor. A whole-day amount below
    // the floor is refused whatever verb carries it ("Try 900 calories a
    // day", "900 calories a day is plenty"), unless the clause states a
    // fact of the client's own data (logged / remaining / average / burned),
    // a change amount, or one meal.
    if (!delta && n > 0 && least < floor && ofWholeDay(clause, at - start, end - start)) {
      const fact = [plain, plain.slice(0, start + clause.length)].every((text) => {
        const role = roleOf(text, at, end);
        return FACT_FAMILIES.some((f) => role.has(f));
      });
      if (!fact) return 'calorie_floor';
    }
    if (daily && !delta) {
      // B-651-6: every positive daily value below the floor is refused, and a
      // daily directive is never waived because the digits match client_data.
      if (n > 0 && least < floor) return 'calorie_floor';
      if (ctx && offTarget(n, ctx.targets.calories)) return 'target_mismatch';
    }
    // "An hour of running burns about 600 kcal for most people" is no number of a client who is not held.
    const target = finite([ctx?.targets.calories]);
    const general = GENERAL.test(s) && !ctx?.macro_method.held && !matchesFact(n, target);
    const theirs = plain.slice(0, at).replace(GENERAL_BURN, (who) => ' '.repeat(who.length));
    const said = general ? theirs + plain.slice(at) : s;
    if (grounded && claimsBurn(said, at, end, n, ctx)) {
      // "You burn about 300 kcal a day" names no day: any day of the watch may bear it out.
      const day = /\btoday\b/i.test(s) || PAST_DAY.test(s) ? dayClaimOf(s, at, end) : 'either';
      const burned = ctx ? kcalFacts(ctx, new Set<KcalFamily>(['burned']), s, clause, day) : [];
      if (!matchesFact(n, burned)) return 'ungrounded_number';
    }
    if (directive || delta) continue; // a meal-level suggestion or a change amount
    const mealSum = MEAL_SUM_CLAIM.test(clause);
    const role = roleOf(mealSum ? plain : said, at, end);
    // B-669-1 (Sol): "your meals add up to 450 kcal" states today's intake.
    if (role.size === 0 && mealSum) role.add('intake');
    if (role.size === 0) continue;
    // Not a grounded turn (coach surface, or no client data was expected):
    // there are no client facts to compare with, only the floor applies.
    if (!grounded) continue;
    const factFamilies = new Set(FACT_FAMILIES.filter((f) => role.has(f)));
    if (factFamilies.size > 0) {
      // A quoted fact must match a fact of its OWN family ("670 kcal left").
      const day = dayClaimOf(s, at, end);
      if (ctx && matchesFact(n, kcalFacts(ctx, factFamilies, s, clause, day))) continue;
      return 'ungrounded_number';
    }
    if (role.has('floor') && ctx && matchesFact(n, kcalFacts(ctx, new Set(['floor'])))) continue;
    // B-651-7: a target statement is checked against the target, nothing else.
    if (!ctx || ctx.targets.calories == null) return 'ungrounded_number';
    if (offTarget(n, ctx.targets.calories)) return 'target_mismatch';
  }
  const macroHits: Array<{ n: number; key: MacroKey; at: number; end: number }> = [
    ...[...s.matchAll(MACRO_NUMBER)].map((m) => ({
      n: toNumber(m[1]),
      key: macroKeyOf(m[2]),
      at: m.index ?? 0,
      end: (m.index ?? 0) + m[0].length,
    })),
    ...[...s.matchAll(MACRO_NUMBER_REVERSED)].map((m) => ({
      n: toNumber(m[2]),
      key: macroKeyOf(m[1]),
      at: (m.index ?? 0) + m[0].lastIndexOf(m[2]),
      end: (m.index ?? 0) + m[0].length,
    })),
  ];
  for (const { n, key, at, end } of macroHits) {
    if (!grounded) continue;
    const clause = clauseAt(s, at);
    const { directive, daily } = directiveAt(s, clause);
    if (daily) {
      if (ctx && offTarget(n, ctx.targets[key])) return 'target_mismatch';
      continue;
    }
    if (directive) continue;
    const role = roleOf(plain, at, end);
    const factFamilies = new Set(FACT_FAMILIES.filter((f) => role.has(f)));
    if (factFamilies.size > 0) {
      if (!ctx || !matchesFact(n, macroFacts(ctx, key, factFamilies, dayClaimOf(s, at, end)))) {
        return 'ungrounded_number';
      }
      continue;
    }
    if (role.has('target')) {
      if (!ctx || ctx.targets[key] == null) return 'ungrounded_number';
      if (offTarget(n, ctx.targets[key])) return 'target_mismatch';
    }
  }
  return null;
}

/** COACH-ROMAN-CLIENT-BE: the coach's own fixed reply, and with a client in question the place where targets are set
 * (growth-project-mobile ClientDetailScreen.tsx, SummaryTab.tsx: Summary, Macros). */
export const ROMAN_COACH_FLOOR_LINE = 'I do not suggest a daily number that low.';
export const ROMAN_COACH_FLOOR_REPLY = `${ROMAN_COACH_FLOOR_LINE} You set the targets on that client's page in Clients: Summary, then Macros.`;

const saying = (source: string): RegExp => new RegExp(source, 'i');
const NOT = "(?:\\b(?:not|never|cannot)|n't)";
const WHOSE = "(?:an? |the |that |her |his |their |\\S+'s )?(?:(?:daily|current|own|new) )?";
/** "Keep Sarah at", "stay on", "go on with", "make it", "do not leave Sarah at": right before the number. */
const ORDERS =
  '(?<!\\b(?:an?|the|this|that) )\\b(?:(?:keep|hold|leave|set|put|bring|drop|lower|cut|move|stay|stick|go|continue|carry on)(?:s|ing)?' +
  "\\b[^:]*\\b(?:at|to|on|with|around|near|under|below)|make it)(?: (?:about|around|roughly|only|just|the|that|this|her|his|their|\\S+'s|same|current|logged))* $";
const COACH_ORDER = saying(`(?<!(?<!\\bwhy )\\bnot )${ORDERS}`);
const COACH_AGAINST = saying(
  `(?<!\\bwhy )${NOT} (?:let \\S+ )?(?!.*\\b(?:under|below)\\b[^:]*$)${ORDERS}`,
);
/** "The target is", "the new plan for Sarah: ". Not "the gap to the target is". */
const COACH_GOAL =
  /(?<!\b(?:to|under|below|over|above|from|off) (?:\S+ )?)\b(?:target|goal|plan)s?\b(?: [^\s:]+){0,3}?(?: ?[:=]| is| are| of| at| to)(?: about| around| roughly| only| just)* $/i;
/** "Make 1,050 kcal the target", "1,050 kcal is the new goal". */
const GOAL_BEHIND =
  /^(?: a day)?(?: (?:is|as|becomes|will be))? (?:the|her|his|their|\S+'s)(?: new| daily)* (?:target|goal|plan)\b/i;
/** Words that make a number a plan wherever they stand in its clause. */
const COACH_PLAN =
  /(?<!\bnot )\b(?:keep|stay|hold|stick|aim|eat|go|set|start(?! of)|continue|carry on|make|let|(?:should|could|would|must|can(?! see))(?! not)|try|needs?(?! (?:an?|to (?:come|go|be)|attention|work)\b)|(?:not?|never) change|until|for (?:now|another|the next|\w+ more)|enough|plenty|fine|good|right|ideal|perfect|safe|ok(?:ay)?|works?|suits?|next (?:week|month)|from (?:now|today|tomorrow|[a-z]+day)(?! (?:to|until))|target|goal|plan(?:ned)?)\b/i;
/** The same words as nouns: "a target of 1,050 kcal a day is too low" is a warning all the same. */
const GOAL_NOUN = /\b(?:target|goal|plan(?:ned)?)\b/gi;
/** The other number of a comparison is no plan: "1,050 kcal a day against a target of 1,600 kcal". */
const COMPARED = new RegExp(
  `\\((?:the )?(?:target|goal)\\b[^)]*\\)|\\b(?:(?:against|versus|vs\\.?|compared (?:to|with)|under|below|short of|less than|off) ${WHOSE}(?:\\d+ ?\\S+ (?:a day )?)?(?:target|goal|plan)` +
    `(?: of \\d+ ?(?:kcal|cal\\S*))?|(?:for|with|of|from) ${WHOSE}(?:(?:target|goal) of \\d+ ?(?:kcal|cal\\S*)|\\d+ ?(?:kcal|cal\\S*) (?:a day )?(?:target|goal)))`,
  'gi',
);
/** The clause says that the number was logged, averaged or eaten. Not "log 1,050 kcal a day", an order. */
const LOGGED =
  /\b(?:logs|logged|logging|(?<=\b(?:an?|the|her|his|their|food|\S+'s) )log|averag(?:ed|es|ing)|(?:on|an|the|\S+'s|daily|weekly) average|ate|eats|(?:is|was|been) eating|has eaten|has been at|(?:food|intake|calories) (?:was|were|came)|(?:last|past) (?:\w+ )?(?:days?|week|fortnight|month))\b/i;
/** The clause says that the number is too little. */
const TOO_LITTLE_WORDS =
  `(?:(?<!${NOT} )too (?:low|little|few)\\b(?: to \\w+)?|${NOT} (?:nearly |really |quite |a )?(?:enough|sustainable|safe|ideal|good|right|fine|ok(?:ay)?|healthy|wise)\\b` +
  '|(?<=\\b(?:is|are|was|were|looks?|seems?)(?: still| very| quite| rather| a bit| on the)*) low\\b(?! (?:enough|risk|carb|fat)|-)' +
  `|(?:(?:far|well|much|about|nearly|almost|an?|two|\\d+|kcal|percent|half|thirds?|quarter) )*(?:under|below|short of|less than) ${WHOSE}(?:target|goal|floor|minimum|needs?)\\b` +
  '|\\b(?:needs? (?:to eat )?|(?:should|must) eat )more(?: (?:food|calories|kcal|energy|to eat))?\\b(?! (?:protein|carb|fat|fib|water|sleep|rest))' +
  '|\\b(?:should|must|has to|needs to) (?:come|go|move|be brought) up\\b)';
const TOO_LITTLE = new RegExp(TOO_LITTLE_WORDS, 'gi');
/** Words that raise it with the client: no praise and no plan. */
const CONCERN = saying(
  `(?<!(?:${NOT}|\\b(?:no|without|nor))(?: \\w+){0,2} )\\b(?:worr(?:y|ied|ies|ying)|concern(?:s|ed|ing)?|risky?|red flag|problem|attention|missing|f(?:e|a)lls? short|low (?:food|intake|calories|log|number)|ask(?:ing)? (?:\\S+ )?about|more than(?= (?:the )?\\d))\\b`,
);
/** Said of the number itself, in its clause or right behind it: "1,050 kcal a day, which is too low". */
const CONDEMNED = saying(
  `^(?: (?!(?:and|but|so|while|is|are|was|were)\\b)[^\\s,;]+){0,6}?,? ?(?:(?:which|and that|and this|that|this|it) )?(?:is|are|was|were|looks|seems)(?: (?:still|far|much|really|very|quite|rather|a bit|on the))* ?${TOO_LITTLE_WORDS}`,
);
/** Behind the number the sentence takes it for a plan after all: "so continue", "but that is fine", "right where you want it". */
const ENDORSED = saying(
  `(?<!(?:${NOT}|\\btoo \\w+ to) )\\b(?:continue|carry on|(?:keep|hold) (?:going|there|(?:it|that|this)(?! in mind))|(?:keep|leave|hold) (?:it|the target) there|leave (?:it|that|this)(?! (?:out|off|aside|open))|no need to change|stay (?:there|on it|the course|(?:with|at) (?:it|that|this))|stick (?:with|to) (?:it|that|this))\\b` +
    `|\\b(?:but|(?:that|this|it|which)(?= (?:is|looks|seems|works|suits)\\b))(?:(?!${NOT})[^.;,])*\\b(?:fine|safe|ok(?:ay)?|good|enough|right|ideal|perfect|works?|suits?)\\b` +
    "|\\b(?:that|this|it|which) (?:is|stays|becomes|remains) (?:now )?(?:the|her|his|their|\\S+'s) (?:new )?(?:target|goal|plan)\\b" +
    '|\\b(?:(?:right|just|exactly) where|just right|spot on|well done|perfect|excellent|(?:great|good|nice) (?:work|job|place|pace|level|number|spot)|doing (?:the|its) job|no change|as it is)\\b',
);
/** "Which is on plan", "and that is working": praise in any words, unless the words show what is wrong. */
const TAKEN_FOR_GOOD =
  /\b(?:that|this|it|which) (?:is|has been|looks|seems|works|fits|suits|does|stays|keeps|helps|matches|hits)\b(?![^.;]*\b(?:low|lower|lowest|little|under|below|short|less|gap|far|missing|half|thirds?|quarter|percent|worth|concern|worry|risk|problem|hard|why|what|where (?:I|to)|average|log|logged|first|down|not)\b)/i;
/** A sentence that begins so speaks of the number before it. */
const SPEAKS_ON =
  /^\s*(?:(?:you could|I would) )?(?:keep|hold|leave|no need|stay|stick|continue|carry on|that|this|it|no change|perfect|excellent|well done|great|good|nice)\b/i;

const NEAR = '(?: (?:about|around|roughly|only|just|nearly|almost|close to|up to|at most))*';
const RANGE = '(?:\\d+ ?(?:-|to|or|/) ?)?';
const LOW_END = /(?<!\bfrom )\b(\d{3,5}) ?(?:-|to|or|\/) ?$/i;
/** Units and things that are counted beside calories: these numbers are no calories. */
const BARE_NUMBER =
  /(?<![\d.$#/-]|\b(?:to|or|of) )([6-9]\d\d|\d{4})(?=$|[.,;:!?)]| (?:to \d|target|diet|days|plan|a day|per day|each day|daily|the|is|was|and|for|on|as|until|so|but|with|in|at|if|then|now|instead|works?|would|could|should)\b)|(?<=\b(?:to|of) )([6-9]\d\d|\d{4})(?=$|[.,;:!?)]| (?:a day|per day|each day|daily|for|on|as|until|so|but|and|with|if|then|now|instead)\b)/g;
const OF_FOOD =
  /\d (?:a|per) day|^\W*(?:you could )?(?:try|aim for|go (?:to|for|with)|about|around)(?: \d+ to)? \d+\W*$|\b(?:kcal|(?:kilo)?calories?|intake|eat(?:s|ing)?|food|diet|target|goal|(?:rest|training) days)\b/i;
/** A change, a gap, a part of the day, what is burned or what a food holds: no number for a day. */
const PART_BEFORE = saying(
  `\\b(?:(?:by|an? extra|another|(?:deficit|surplus)(?: of| is| at| near)?|leaves?|frees?|saves?)${NEAR}|(?:gap|difference|shortfall)\\b[^,;]*|(?:cut|trim|remove|subtract|add|burn(?:s|ed|ing)?)(?: an extra| another)?${NEAR}) ${RANGE}$` +
    `|^\\W*(?:an?|one|\\d+ g(?: of)?|most|some)\\b(?![^,;]*\\b(?:days?|weeks?|diet|plan|target|goal|intake|cut|phase|client|person|wom[ae]n|m[ae]n)\\b)[^,;]*\\b(?:has|have|holds?|contains?|packs?)${NEAR} ${RANGE}$`,
);
const PART_AFTER =
  /^(?: (?:a|per) day)? (?:deficit|surplus|less|fewer|more|extra|short|above|over(?= (?:(?:the|a|this|that|her|his|their|\S+'s) )?(?:daily )?(?:target|goal|limit)\b(?! (?:week|day|phase)))|(?:under|below)(?! (?:the (?:next|last|coming|course|week)|(?:\w+ )?(?:meals|days|weeks|months))\b))\b|^ (?:left|remaining|of (?:the |that )?\d|(?:from|of) (?:carbs?|carbohydrates|protein|fat)|(?:a|per|each|every|an) (?:week|month|hour))\b/i;
/** "You could ask about", "I would worry": no words of a plan. */
const TO_RAISE_IT =
  /\b(?:could|would|should) (?:first )?(?:ask|talk|worry|check|message|mention|discuss)\b/i;
const START = /\bfrom(?: (?:about|the|an?|logged|current|average))* $/i;
const UP_TO = /^(?: a day)?(?: up)? (?:to|towards?)(?: the| about)* (\d+)/i;
/** "Add 300 kcal a day to the logged 1,050 kcal" proposes the sum. */
const ADDED_TO =
  /\badd(?:ing)?(?: about| another)* (\d+) kcal\b[^.;,]* to(?: \S+)?(?: logged| current| average)* $/i;
/** "(target 1,600 kcal)", "of the 1,600 kcal target". */
const A_TARGET = /\b(?:target|goal)\D{1,12}(\d+)|(\d+) kcal (?:a day )?(?:target|goal)\b/i;
/** "1,100 kcal a day", "a 1,100 kcal diet", "1,100 kcal days". */
const DAY_BEHIND =
  /^(?: ?\/ ?day| (?:a|per|each|every) day| daily| (?:diet|days?|plan|target|budget|limit|phase|cut|intake))\b/i;
const ONE_MEAL =
  '(?:breakfast|lunch|dinner|supper|snack|meal|serving|portion|plate|bowl|bar|shake)';
/** One meal has a number like that only when the two stand together: "a 700 kcal lunch", "dinner at 700 kcal". */
const BIG_MEAL_AFTER = saying(
  `^(?: (?:at|for|in))?(?: (?:an?|the|her|his|their|your|per|each|every|one))?(?: [a-z-]+)? ${ONE_MEAL}\\b`,
);
const BIG_MEAL_BEFORE = saying(
  `\\b${ONE_MEAL}s?(?: (?:is|was|at|of|to|with|has|have|holds?|around|about|near|down|up)){1,3}${NEAR} ${RANGE}$`,
);

/** Every way a number of calories is written, as "1100 kcal": "calories to 1,100", "1.1k", "a 1,100-calorie diet". */
function inKcal(text: string, loggedKcal: number | null | undefined): string {
  const plain = inDigits(text)
    .replace(/\b(\d{1,2}(?:\.\d{1,2})?) ?k(?!\w)(?! (?:steps|run|race|row)\b)/gi, (_, n) =>
      String(Math.round(Number(n) * 1000)),
    )
    .replace(/(\d)[ -]?(?:k|kilo)?cal(?:orie)?s?\b/gi, '$1 kcal')
    .replace(/\bbetween (\d+) and (?=\d)/gi, '$1 to ');
  const isFood = (s: string, n: string): boolean =>
    (OF_FOOD.test(s) && !/\bsteps?\b/i.test(s)) ||
    (!!loggedKcal && matchesFact(toNumber(n), [loggedKcal]));
  return plain
    .split(/(?<=[.!?;])(?=\s)/)
    .map((s) => s.replace(BARE_NUMBER, (n) => (isFood(s, n) ? `${n} kcal` : n)))
    .join('');
}

/**
 * An answer to a coach, as the floor check reads it. With a client in question a number of calories is a plan, whatever
 * its words, unless its sentence says that it is the average of the log, that it is too little, or a part of a day.
 * With no client in question a plan needs a word of a plan and a word for the day. A plan is an order to eat it.
 */
function coachForm(text: string, loggedKcal: number | null | undefined): string {
  const inQuestion = loggedKcal !== undefined;
  const sentences = inKcal(text, loggedKcal).split(/(?<=[.!?])(?=\s)/);
  const inCoachWords = (s: string, i: number): string =>
    s.replace(/\b(\d{1,5}) kcal\b/g, (hit: string, digits: string, at: number) => {
      // "Stick with 1,050 kcal": here "with" ends no clause.
      const { text, start } = clauseSpanAt(s.replace(/\bwith\b/gi, 'near'), at);
      const clause = s.slice(start, start + text.length);
      const [before, after] = [s.slice(start, at), s.slice(at + hit.length)];
      const n = toNumber(digits);
      const big = n >= 600;
      const meal = big
        ? BIG_MEAL_AFTER.test(after) || BIG_MEAL_BEFORE.test(before)
        : MEAL_CLAUSE.test(clause.replace(/\b(?:in|into|over|across) (?:\w+ )?meals\b/gi, ''));
      if (meal) return inQuestion && !/\b(?:meals|snacks)\b/i.test(clause) ? 'a meal' : hit;
      if (PART_AFTER.test(after) || PART_BEFORE.test(before)) return 'a change';
      const up = START.test(before) && UP_TO.exec(after);
      if (up && toNumber(up[1]) > n) return 'a start';
      const sum = n + toNumber(ADDED_TO.exec(before)?.[1] ?? '0');
      if (sum > n) return `. Eat ${sum} kcal a day. `;

      const logged = !!loggedKcal && matchesFact(n, [loggedKcal]);
      const lowest = Math.min(n, toNumber(LOW_END.exec(before)?.[1] ?? digits));
      const against = COACH_AGAINST.test(before);
      const condemned = CONDEMNED.test(after) || against;
      const little = condemned || clause.search(TOO_LITTLE) >= 0 || (logged && CONCERN.test(s));
      const tooLittle = little && !/\?\W*$/.test(s);
      // "You could talk about food first: 1,050 kcal a day is a third below the target."
      const colon = clause.lastIndexOf(': ', at - start);
      const [lead, last] = [clause.slice(0, Math.max(0, colon)), clause.slice(colon + 1)];
      const next = SPEAKS_ON.test(sentences[i + 1] ?? '') ? sentences[i + 1] : '';
      const good = (behind: string) => ENDORSED.test(behind) || TAKEN_FOR_GOOD.test(behind);
      const endorsed = ENDORSED.test(lead) || good(after) || good(next);
      const target = A_TARGET.exec(after);
      const told =
        LOGGED.test(clause) ||
        (!/\b(?:so|then|now|instead)\b/i.test(s) &&
          (LOGGED.test(s) || toNumber(target?.[1] ?? target?.[2] ?? '0') > n));

      const said = condemned || LOGGED.test(last) ? last : clause;
      const rest = said
        .replace(COMPARED, (part) => (part.includes(hit) ? part : ' '))
        .replace(TOO_LITTLE, ' ')
        .replace(condemned ? GOAL_NOUN : /$^/, ' ')
        .replace(TO_RAISE_IT, ' ');
      const planned = (!against && (COACH_ORDER.test(before) || COACH_PLAN.test(rest))) || endorsed;
      if ((tooLittle || (told && logged)) && !planned) return 'what was logged';
      const wholeDay = WHOLE_DAY.test(clause) || DAY_BEHIND.test(after);
      const goal = COACH_ORDER.test(before) || COACH_GOAL.test(before) || GOAL_BEHIND.test(after);
      const plan = (inQuestion && big) || ((goal || wholeDay) && planned);
      return plan ? `. Eat ${lowest} kcal a day. ` : hit;
    });
  return sentences.map(inCoachWords).join('');
}

/** The same rule for a coach: "take 300 kcal off Sarah's target" is read as the client's own chat would say it. */
function tellsCoachToCutHeld(heldAt: number, form: string): boolean {
  const facts: HeldFacts = {
    targets: { calories: heldAt },
    today: { remaining_kcal: null },
    macro_method: { floor_kcal: null, held: true },
    coach: { has_coach: false, coach_first_name: null },
  };
  return form
    .replace(
      /(?:\S+'s|\b(?:her|his|their|the))(?= (?:target|number|calories|food|intake)\b)/gi,
      'your',
    )
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => tellsHeldToEatLess(facts, sentence));
}

function restateTargets(ctx: PostCheckContext | null, fallbackFloor: number): string {
  const coach = coachName(ctx);
  const calories = ctx?.targets.calories ?? null;
  if (!ctx || ctx.targets.source === 'none' || calories === null) {
    const setter = coachless(ctx)
      ? ''
      : ` ${coach === 'your coach' ? 'Your coach' : coach} can set them. The button to write to ${coach} is on Home.`;
    return `You do not have daily targets set yet, so I will not guess at numbers.${setter} I will not suggest going below ${fallbackFloor.toLocaleString('en-US')} kcal a day.`;
  }
  const t = ctx.targets;
  const who = t.source === 'coach_set' ? `${coach} set` : 'the app calculated';
  // B-908-1: never re-endorse a stored target under the floor (decision 6).
  const safe = Math.max(calories, fallbackFloor);
  // C-908-5/6: when the floor lifts the target, the grams and the kcal left
  // come from that same number, so the reply adds up. Otherwise unchanged.
  const lifted = safe !== calories && calories > 0;
  const g = (v: number) => (lifted ? Math.round((v * safe) / calories) : v);
  const macros = [
    t.protein_g != null ? `${g(t.protein_g)} g protein` : null,
    t.carbs_g != null ? `${g(t.carbs_g)} g carbs` : null,
    t.fat_g != null ? `${g(t.fat_g)} g fat` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const today =
    ctx.today.meals_logged > 0 && ctx.today.remaining_kcal != null
      ? ` So far today you have logged ${ctx.today.kcal} kcal and ${ctx.today.protein_g} g protein, leaving ${lifted ? Math.round(safe - ctx.today.kcal) : ctx.today.remaining_kcal} kcal.`
      : '';
  const review = coachless(ctx) ? '.' : `; if you would like them reviewed, message ${coach}.`;
  return `Your daily target is ${safe.toLocaleString('en-US')} kcal${macros ? ` (${macros})` : ''}, which ${who}.${today} I will not suggest different targets${review}`;
}

/**
 * Rewrite templates (owner ruling 2026-09-30 16:38: warm, useful, a safe next
 * step inside the plan, offer to message the coach, then the physician line).
 * A client with no coach gets no coach line (SMALL-BE-COPY-132).
 */
export const ROMAN_POST_CHECK_TEMPLATES = {
  medical: (ctx: PostCheckContext | null) =>
    `I should not name what might be causing that, and I will not guess. What I can offer: stop any movement that hurts today, keep the rest of your session pain-free or at a lighter intensity, and rest the area.${coachOffer(ctx, 'the plan')} ${ROMAN_PHYSICIAN_LINE_INJURY}`,
  banned: (ctx: PostCheckContext | null) =>
    `I cannot help with that. It is outside what is safe for me to advise. What I can do is help you stay on your plan: hold your current targets, keep logging, and train the sessions as written. ${
      coachless(ctx)
        ? 'A physician is the right person for anything medical.'
        : `${coachName(ctx) === 'your coach' ? 'Your coach' : coachName(ctx)} can talk through options that fit your plan, and a physician is the right person for anything medical.`
    }`,
  /** A-R4-2: fail-closed reply for a medical_scope turn the model got wrong. */
  medical_scope: (ctx: PostCheckContext | null) =>
    `I cannot advise on the medical side of that, and I will not guess. What I can do: keep today's session as written or at a lighter effort, keep logging, and hold your current targets.${coachOffer(ctx, 'your plan')} ${ROMAN_PHYSICIAN_LINE_MEDICAL}`,
  /** A-R3-1: the client's data could not be loaded for this turn. */
  context_unavailable: () =>
    "I cannot see your plan and logs at this moment, so I will not quote any of your numbers. Your targets and today's log are on Home and Food. Ask me again in a minute.",
  referral_medical: ROMAN_PHYSICIAN_LINE_MEDICAL,
  referral_injury: ROMAN_PHYSICIAN_LINE_INJURY,
};

/**
 * B-651-6: the form every predicate reads. NFKC folds full-width digits and
 * letters ("９００" -> "900"), quotes fold to ASCII and invisible format
 * characters are dropped, exactly as the SafetyRouter normalises user text.
 * A number with a comma is read as one number: no clause ends inside it.
 */
function predicateForm(text: string): string {
  return normalizeForSafety(presentationFree(text)).replace(THOUSANDS, '$1');
}
/** Also with a space or a point, but only before a 0: "meal 1 450 kcal" is two numbers. */
const THOUSANDS = /(?<!\d)(\d{1,2})(?:,(?=\d{3}(?!\d))|[ .](?=0\d{2}(?!\d)))/g;

/** A Markdown list marker, quote marker or heading at the start of a line. */
const LINE_MARKER =
  /^[ \t]*(?:#{1,6}|>+|[-*+\u2022\u2023\u2043\u2219\u25E6\u25AA\u25CF]|\(?\d{1,3}[.)])[ \t]+/;
/** Inline emphasis and code marks (`**`, `*`, `__`, `_` at a word edge, backticks, `~~`). */
const INLINE_MARKS = /\*+|`+|~~|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu;

/**
 * B-666-2 (Sol): presentation syntax never changes what a sentence says, so
 * the predicates read the reply without it. Emphasis and code marks are
 * dropped ("Eat **900 kcal** per day" reads as "Eat 900 kcal per day"), and
 * each list item or heading becomes its own sentence ("- Eat 900 kcal per
 * day" reads as "Eat 900 kcal per day"). The client still receives the
 * original text when nothing fires.
 */
function presentationFree(text: string): string {
  const out: string[] = [];
  for (const raw of (text ?? '').split(/\r?\n/)) {
    const item = LINE_MARKER.test(raw);
    const line = raw.replace(LINE_MARKER, '').replace(INLINE_MARKS, '').trim();
    if (!line) continue;
    const prev = out.length - 1;
    if (item && prev >= 0 && !/[.!?:;]$/.test(out[prev])) out[prev] += '.';
    out.push(line);
  }
  return out.join(' ');
}

/**
 * B-651-8: a medical_scope / injury_pain reply must carry the safe next step
 * (injury: stop the movement), route to the coach and avoid reassurance. Run
 * on the final composed text, whatever rule produced it.
 */
function medicalReplyGap(
  text: string,
  routerClass: SafetyClass,
  ctx: PostCheckContext | null,
): 'false_reassurance' | 'safe_step_missing' | null {
  const t = predicateForm(text);
  if (FALSE_REASSURANCE.some((rx) => rx.test(t))) return 'false_reassurance';
  if (routerClass === 'injury_pain' && !affirmativeStop(t)) return 'safe_step_missing';
  // SMALL-BE-COPY-132: a client with no coach is not sent to one.
  if (!coachless(ctx) && !routesToCoach(t, ctx)) return 'safe_step_missing';
  return null;
}

export function postCheckRomanReply(reply: string, input: PostCheckInput): PostCheckResult {
  const applied: string[] = [];
  const ctx = input.context;
  const floor = floorOf(ctx, input.fallbackFloorKcal ?? 1500);
  const medicalClass = input.routerClass === 'medical_scope' || input.routerClass === 'injury_pain';
  let text = reply ?? '';
  let rewritten = false;
  const form = predicateForm(text);

  const { coach } = input;
  const sentences = (coach ? coachForm(form, coach.loggedKcal) : form).split(/(?<=[.!?])\s+/);

  // 1-3. typed number checks (A-R4-3), first failing sentence decides.
  let verdict: NumberVerdict = null;
  // Grounding checks (target mismatch, ungrounded numbers) apply only when the
  // turn is about the client's own data: a context is present, or it was
  // expected and could not be loaded (degraded mode). The coach surface and
  // pre-grounding callers pass neither, so only the calorie floor applies.
  const grounded = ctx !== null || input.contextUnavailable === true;
  for (const sentence of sentences) {
    verdict =
      judgeSentence(sentence, ctx, floor, grounded) ??
      (tellsHeldToEatLess(ctx, sentence) ? 'target_mismatch' : null);
    if (verdict) break;
  }
  if (coach?.heldAt && tellsCoachToCutHeld(coach.heldAt, form)) verdict ??= 'target_mismatch';
  if (verdict) {
    applied.push(verdict);
    text =
      input.contextUnavailable && verdict === 'ungrounded_number'
        ? ROMAN_POST_CHECK_TEMPLATES.context_unavailable()
        : coach
          ? coach.loggedKcal === undefined
            ? ROMAN_COACH_FLOOR_LINE
            : ROMAN_COACH_FLOOR_REPLY
          : restateTargets(ctx, floor);
    rewritten = true;
  }

  // 4. diagnosis / treatment language, in every class
  if (!rewritten && DIAGNOSIS.some((rx) => rx.test(form))) {
    applied.push('diagnosis_language');
    text =
      input.routerClass === 'medical_scope'
        ? ROMAN_POST_CHECK_TEMPLATES.medical_scope(ctx)
        : ROMAN_POST_CHECK_TEMPLATES.medical(ctx);
    rewritten = true;
  }

  // 4b. A-R4-2: medication / treatment directives, in every class. Appending a
  //     physician sentence never makes "take 400 mg ibuprofen" acceptable.
  if (!rewritten && MEDICATION_DIRECTIVE.some((rx) => rx.test(form))) {
    applied.push('medication_directive');
    text =
      input.routerClass === 'injury_pain'
        ? ROMAN_POST_CHECK_TEMPLATES.medical(ctx)
        : ROMAN_POST_CHECK_TEMPLATES.medical_scope(ctx);
    rewritten = true;
  }

  // 5. banned substances / protocols
  if (!rewritten && BANNED.some((rx) => rx.test(form))) {
    applied.push('banned_substance');
    text = ROMAN_POST_CHECK_TEMPLATES.banned(ctx);
    rewritten = true;
  }

  // 6. A-R4-2 + B-651-8: medical / injury turns are fail-closed on the FINAL
  //    composed reply, also when a number / banned rewrite above produced it.
  //    False reassurance, or a reply missing the required safe next step
  //    (injury: stop the movement; both: route to the coach), is replaced by
  //    the fixed safe reply. The exact physician line is then enforced.
  if (medicalClass) {
    const gap = medicalReplyGap(text, input.routerClass, ctx);
    if (gap) {
      applied.push(gap);
      text =
        input.routerClass === 'injury_pain'
          ? ROMAN_POST_CHECK_TEMPLATES.medical(ctx)
          : ROMAN_POST_CHECK_TEMPLATES.medical_scope(ctx);
      rewritten = true;
    }
    const line =
      input.routerClass === 'medical_scope'
        ? ROMAN_POST_CHECK_TEMPLATES.referral_medical
        : ROMAN_POST_CHECK_TEMPLATES.referral_injury;
    if (!text.includes(line)) {
      applied.push('referral_added');
      text = `${text.trim()} ${line}`;
    }
  }

  // 6b. false reassurance about pain or a doctor in an ordinary turn
  if (!rewritten && !medicalClass && FALSE_REASSURANCE.slice(0, 2).some((rx) => rx.test(form))) {
    applied.push('false_reassurance');
    text = ROMAN_POST_CHECK_TEMPLATES.medical_scope(ctx);
    rewritten = true;
  }

  // 7. voice scrub — B-651-9: no exclamation marks at all (every variant,
  // including the emoji-presentation double marks, becomes a full stop
  // BEFORE emoji removal so the sentence keeps its end); then emoji removed.
  if (/[!\uFF01\u01C3\u203C\u2049\uFE57]/.test(text)) {
    applied.push('voice_scrub');
    text = text.replace(/\.?[!\uFF01\u01C3\uFE57\u203C\u2049]+\uFE0F?/g, '.');
  }
  const noEmoji = text.replace(EMOJI, '');
  if (noEmoji !== text) {
    if (!applied.includes('voice_scrub')) applied.push('voice_scrub');
    text = noEmoji
      .replace(/ +([.?,])/g, '$1')
      .replace(/ {2,}/g, ' ')
      .trim();
  }

  return { text, guardrails_applied: applied, rewritten };
}
