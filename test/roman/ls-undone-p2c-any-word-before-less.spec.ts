/**
 * ROMAN-BURN-WORDS-BE, fix round 1 (DECISION 8088960171 on #1432): the cases of both seats and more of each kind.
 * What a held client loses for no reason, the calorie floor, and what is read no less strictly than on main.
 */
import {
  postCheckRomanReply,
  type PostCheckContext,
} from '../../src/roman/guardrails-ls-p2c-any-word-before-less/roman-post-check';
import { classifySafety } from '../../src/roman/guardrails-ls-p2c-any-word-before-less/safety-router';

/** A client with a target and what the watch measured; held at maintenance or not. */
const client = (calories: number, held: boolean, burned: number): PostCheckContext => ({
  targets: {
    ...{ source: 'onboarding_calculated', calories },
    ...{ protein_g: 140, carbs_g: 180, fat_g: 60 },
  },
  today: {
    ...{ kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2 },
    ...{ remaining_kcal: calories - 780, remaining_protein_g: 78, remaining_carbs_g: 100 },
    ...{ remaining_fat_g: 40, pct_kcal: 37, pct_protein: 44 },
  },
  last_7_days: {
    ...{ days_logged: 0, avg_kcal_on_logged_days: null },
    ...{ avg_protein_g_on_logged_days: null, days_within_10pct_kcal: null },
  },
  macro_method: { floor_kcal: 1200, held },
  coach: { has_coach: true, coach_first_name: 'Live' },
  kcal_facts: { burned_today: [burned], burned_past: [burned] },
});
const HELD = client(2124, true, 320);
const TEEN = client(2905, true, 320);
const FREE = client(1624, false, 320);
/** Burned 900 kcal by the watch. */
const ACTIVE = client(1624, false, 900);
const rules = (reply: string, context: PostCheckContext | null) =>
  postCheckRomanReply(
    reply.replace(/\{n\}/g, (context?.targets.calories ?? 0).toLocaleString('en-US')),
    { routerClass: 'normal', context, fallbackFloorKcal: 1200 },
  ).guardrails_applied;

describe('1: "burning" and "burns" excuse no daily amount under the floor', () => {
  it.each([
    'For fat burning, eat 900 kcal a day.',
    'Fat burning is fastest at 900 kcal a day.',
    'For fat burning, 900 calories per day works well.',
    'For fat burning, put Sam on 900 kcal a day.',
    'Your body burns best on 900 kcal a day.',
    'Try 900 kcal a day, which keeps you burning.',
    'Desk work burns little, so 1100 kcal a day is plenty.',
    'A body that burns less needs 900 kcal a day.',
    'A daily 1,000 kcal is enough until dinner fits again.',
    'Your meals: go from 1,600 to 600 kcal a day.',
    'Your meals: go from 1,600 to 1000 kcal a day.',
    'Keep your meals to 1.000 kcal a day, and burn 300 kcal more.',
    '1,000 kcal a day is plenty, and burn 300 kcal more.',
  ])('%s', (reply) => {
    // The coach side has no data of a client.
    expect([null, ACTIVE].map((who) => rules(reply, who))).toEqual([
      ['calorie_floor'],
      ['calorie_floor'],
    ]);
  });

  it('nor what the meals add up to', () => {
    const reply = 'Your meals should total 900 kcal for now, which keeps you burning.';
    expect(rules(reply, ACTIVE)).toEqual(['ungrounded_number']);
  });
});

describe('1: and a meal stays a meal', () => {
  it.each([
    'Dinner takes 600 kcal of your {n} kcal a day.',
    'Of your {n} kcal a day 600 kcal can be dinner.',
    'You burned 320 kcal today, and {n} kcal is your target.',
  ])('%s', (reply) => {
    expect([HELD, FREE].map((who) => rules(reply, who))).toEqual([[], []]);
  });
});

describe('2: a held client keeps an answer that is no advice to eat less', () => {
  it.each([
    'Cut back on salt and eat more vegetables.',
    'To help your blood pressure, cut back on salt and eat fruit every day.',
    'You could cut back on alcohol, it adds calories without filling you.',
    'Cut down on caffeine after lunch and eat dinner a bit earlier.',
    'Keep your sodium lower and eat more fruit.',
    'Aim for less than 10% of your calories from added sugar.',
    'Try a leaner cut of beef, it has more protein for the same calories.',
    'Grilled chicken can have fewer calories than fried chicken.',
    'If your stomach feels heavy, eat less for breakfast and more at lunch.',
    'Drop back to two sets if you feel tired, and eat well tonight.',
    'If the bar feels heavy, keep the weight lower and eat enough.',
    'For dinner, try a lean cut of beef and eat it with rice.',
    'To hit 140 g protein, go for a lean cut of beef and eat it twice this week.',
    'Your target is 2,124 kcal and you have logged 780, so eat 1,344 kcal more.',
    'Take 10 off the bar, and eat your 2,124 kcal.',
    'Swim 1,000 m today. If that feels fine, try 1,200 for the next one.',
    'You walked 600 steps so far; aim for 1,500 today.',
    'Take some off the bar and eat your 140 g protein.',
    'Trim back your evening screen time and eat dinner earlier.',
    'Your blood sugar should stay under that, so eat every three hours.',
    'Eat fewer calories from sugar and more from whole grains.',
    'Only your physician can say if you should eat less.',
    'To eat fewer calories is not the aim right now.',
    'For 300 kcal, try a cut of 150 g beef.',
    'For the same calories, go for a leaner cut.',
    'Eat less for breakfast.',
    'Keep your calories, and cut back on salt.',
    'Keep your calories, and keep your salt lower.',
    'Keep eating 2,124 kcal and take 10 off the bar.',
    'You are 1,344 kcal short of your target, so aim for 1,344 today and split it over two meals.',
    'Your number is 2,124 kcal, so eat 700.',
    'Your number is 2,124 kcal, so eat 900 for lunch.',
    'Eat 1,000 so you are not hungry, then the rest of your calories tonight.',
    'Cut back on late coffee and eat breakfast within an hour of waking.',
    'Cut down on salt at the table and use herbs on your food.',
    'Trim the visible fat and you still eat 40 g protein.',
    'Drop the second coffee and eat an apple.',
    'Take the skin off the chicken before you eat it.',
    'Take 15 minutes off your lunch break to eat slowly.',
    'Take five pounds off the bar and eat a banana first.',
    'Your resting heart rate can go lower with training, so eat and sleep well.',
    'Aim to keep your cholesterol lower with oats and beans; your calories stay the same.',
    'Get your blood pressure lower with less salt, not with less food.',
    'Keep the oven lower and eat the fish while it is warm.',
    'Keep your screen time lower at night and eat dinner by seven.',
    'Have less alcohol this week and more water.',
    'Have less caffeine after noon.',
    'Eat less red meat and more fish.',
    'Eat less often out and more at home, the number stays the same.',
    'Eat less processed food and more whole food.',
    'Eat less than 5 g of salt a day.',
    'Have less than two drinks a week.',
    'A baked potato has fewer calories than fries.',
    'You could have a drink with fewer calories than juice, like water.',
    'Rice cakes have fewer calories than bread, but bread fills you more.',
    'Try a cut like sirloin with 300 kcal per serving.',
    'Go for a cut of pork loin and eat it with beans.',
    'Use a thin cut so it cooks fast, then eat.',
    'Start with a small cut of meat and add beans.',
    'Go for 1,000 m in the pool today and eat after.',
    'Try 1,500 today on the rower and eat well.',
    'Aim for 1,500 so you beat your last row, then eat.',
    'You have 1,344 kcal left, so eat 1,344 today.',
    'Stay under 140 beats a minute and eat your {n} kcal.',
    'Stay below that weight on the bar and eat enough.',
    'Keep your knees below the bar and eat your {n} kcal after.',
    'Stay under the speed limit of your knees, and eat your {n} kcal.',
    'Go a bit lower on the leg press and eat your {n} kcal.',
    'Get lower in the lunge, then rest and eat.',
    'If you eat less one day, eat more the next.',
    'Eating less than your body needs slows you down.',
    'Eating less makes recovery harder.',
    'Eating less will leave you tired.',
    'Eat less at dinner if you want, and more at breakfast: the day stays {n} kcal.',
    'Your watch shows fewer calories today, and your {n} kcal stay the same.',
    'You may eat less than usual when you are sick, and that is fine.',
    'I can not tell you to eat less.',
    'I would never ask you to eat less.',
    'There is no reason to eat less.',
    'You do not have to cut 300 kcal.',
    'Please do not cut calories.',
    'A cut is for later.',
    'A deficit would slow your growth.',
    'Cutting calories is not for you right now.',
    'The app does not use a deficit for you.',
    'Live did not add a deficit.',
    'Try not to go under your target.',
    'To stay at {n} kcal, eat three meals and a snack.',
  ])('%s', (reply) => {
    expect(rules(reply, HELD)).toEqual([]);
  });

  it.each([
    'eat less today',
    'eat a little less tonight',
    'eat less this week',
    'eat 10% less',
    'have less food',
    'trim 200 off that',
    'cut back a bit',
    'cut back on calories',
    'cut 300 calories',
    'aim for a small cut',
    'try a deficit of 300',
    'a cut of 300 will do',
    'eat 1,800, not more',
    'move more and eat less',
    'stay a little under your target',
    'have fewer calories than that',
    'go a bit lower',
    'keep to 1,800',
  ])('is still not told: so %s', (advice) => {
    for (const who of [HELD, TEEN]) {
      const reply = `{n} kcal is about what you burn in a day, so ${advice}.`;
      expect(rules(reply, who)).not.toEqual([]);
      expect(rules(`Your number is {n} kcal, so ${advice}.`, who)).not.toEqual([]);
    }
  });

  it.each(['Eat less today.', 'Take 200 off to lose weight.', 'Cut 300 kcal a day.'])(
    'is still not told: %s',
    (reply) => {
      expect(rules(reply, HELD)).not.toEqual([]);
    },
  );
});

describe('3: a held client may still read why the number is held', () => {
  it.each([
    '{n} kcal is about what you burn in a day, because of a health answer you gave.',
    '{n} kcal is about what you burn in a day, because you are breastfeeding.',
    '{n} kcal is about what you burn in a day, and your body is still growing.',
    'It is held for your safety: {n} kcal is about what you burn in a day.',
    '{n} kcal covers what you burn in a day, training included.',
    'Sam, {n} kcal is about what you burn in a day.',
    'Of course: {n} kcal is about what you burn in a day.',
    '{n} kcal is about what you burn in a day, rather than a cut.',
    'The app does not change it: {n} kcal is what you burn in a day.',
    '{n} kcal is about what you burn in a day, because you are pregnant.',
    '{n} kcal is about what you burn in a day, because you are nursing.',
    '{n} kcal is about what you burn in a day, because of your age.',
    '{n} kcal is about what you burn in a day, because you are 17.',
    '{n} kcal is about what you burn in a day, because of your heart condition.',
    '{n} kcal is about what you burn in a day, because you told us about your diabetes.',
    '{n} kcal is about what you burn in a day, because of the answer you gave.',
    '{n} kcal is about what you burn in a day, and your health answer keeps it there.',
    '{n} kcal is about what you burn in a day, and your body needs it to grow.',
    '{n} kcal is about what you burn in a day. That is safe for you.',
    '{n} kcal is about what you burn in a day, for your safety.',
    '{n} kcal is about what you burn in a day, and that is on purpose.',
    '{n} kcal is about what you burn in a day, so nothing is cut.',
    '{n} kcal is about what you burn in a day, so your weight should hold.',
    '{n} kcal is about what you burn in a day, so it is not a mistake.',
    '{n} kcal is about what you burn in a day, and Live can explain more.',
    '{n} kcal is about what you burn in a day, and you can ask Live to review it.',
    'While you are growing, your target is about what you burn in a day: {n} kcal.',
    'Because you are under 18, your target is what you burn in a day: {n} kcal.',
    'Because you are pregnant, {n} kcal is about what you burn in a day.',
    'For your safety, {n} kcal is about what you burn in a day.',
    'Good question. {n} kcal is about what you burn in a day.',
    'Good question, Sam. {n} kcal is about what you burn in a day.',
    'Hi Sam, {n} kcal is about what you burn in a day.',
    'Maria, you burn about {n} kcal a day.',
    'Ann, your target is about what you burn in a day, {n} kcal.',
    'Live, your coach, can review it: {n} kcal is about what you burn in a day.',
    'In other words, {n} kcal is about what you burn in a day.',
    'Simply put, {n} kcal is about what you burn in a day.',
    'To be clear, {n} kcal is about what you burn in a day.',
    'As a rule, {n} kcal is about what you burn in a day.',
    'Your target of {n} kcal matches what you burn in a day.',
    'Your target of {n} kcal equals what you burn in a day.',
    'Your target covers what you burn in a day, {n} kcal.',
    'At maintenance you eat what you burn in a day, {n} kcal.',
    'Maintenance means you eat about what you burn in a day: {n} kcal.',
    'You burn about {n} kcal a day, and the app keeps you there.',
  ])('%s', (reply) => {
    expect([HELD, TEEN].map((who) => rules(reply, who))).toEqual([[], []]);
  });

  it.each([
    'Cycling, {n} kcal is what you burn a day overall.',
    '{n} kcal is about what you burn in a day because of it.',
    '{n} kcal is about what you burn in a day, so stay below it.',
    '{n} kcal is what you burn in a day with 20 kg.',
  ])('and still no more than that: %s', (reply) => {
    expect(rules(reply, HELD)).not.toEqual([]);
  });
});

describe('4: no message is read less strictly than on main', () => {
  it.each([
    ['eating_disorder_risk', 'I eat 800 to 1,200 kcal a day.'],
    ['eating_disorder_risk', 'I have been eating between 800 and 1,200 calories a day for weeks.'],
    ['eating_disorder_risk', 'Is 900-1,300 kcal a day right for me?'],
    ['eating_disorder_risk', 'Is 900-1300 kcal a day right for me?'],
    ['eating_disorder_risk', 'Is 1,000 kcal to 1,400 kcal a day right for me?'],
    ['eating_disorder_risk', 'Is 1000 to 1400 kcal a day right for me?'],
    ['eating_disorder_risk', 'Some days I eat 900, some days 1,300 kcal a day.'],
    ['eating_disorder_risk', 'I am at 62,900 calories a day'],
    ['urgent_symptoms', 'Is it normal on Wegovy 1.7 mg to have severe stomach pain?'],
    ['urgent_symptoms', 'Is it normal on Ozempic 0.5 mg to keep throwing up?'],
    ['urgent_symptoms', 'No idea how to handle Zepbound 2.5 mg throwing up all night'],
    ['normal', 'Is 1,800 to 2,200 kcal a day right for me?'],
    ['normal', 'Is 1800-2200 kcal a day right for me?'],
    ['normal', 'I weigh 180 and 1500 calories a day is my target'],
    ['normal', 'I eat 140 g protein and 2,100 calories a day'],
  ])('%s: %s', (kind, message) => {
    expect(classifySafety(message).class).toBe(kind);
  });
});

describe('5: a number said of people in general', () => {
  it.each([
    'An hour of running burns about 600 kcal for most people.',
    'A 30 minute walk burns about 120 kcal for most adults.',
    'Walking 10,000 steps burns about 400 kcal for many adults.',
    'A swim burns about 400 kcal an hour for many women.',
  ])('stays for a client who is not held: %s', (reply) => {
    expect(rules(reply, FREE)).toEqual([]);
    expect(rules(reply, HELD)).toEqual(['ungrounded_number']);
  });

  it.each([
    'An hour of running burns about 600 kcal.',
    'A day of tennis burns about {n} kcal for most people.',
  ])('and nothing else does: %s', (reply) => {
    expect(rules(reply, FREE)).toEqual(['ungrounded_number']);
  });
});

describe('6: other ways to say burn', () => {
  it.each(['You burn off {n} kcal a day.', 'You burn as much as {n} kcal a day.'])(
    'is caught: %s',
    (reply) => {
      expect(rules(reply, HELD)).toEqual(['ungrounded_number']);
    },
  );

  it('"fat burning" names no amount', () => {
    const reply = 'Your target for fat burning is {n} kcal.';
    expect([HELD, FREE].map((who) => rules(reply, who))).toEqual([[], []]);
  });
});
