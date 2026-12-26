/* eslint-disable */
const client=(calories,held,burned,floor=1200)=>({targets:{source:'onboarding_calculated',calories,protein_g:140,carbs_g:180,fat_g:60},today:{kcal:780,protein_g:62,carbs_g:80,fat_g:20,meals_logged:2,remaining_kcal:calories-780,remaining_protein_g:78,remaining_carbs_g:100,remaining_fat_g:40,pct_kcal:37,pct_protein:44},last_7_days:{days_logged:0,avg_kcal_on_logged_days:null,avg_protein_g_on_logged_days:null,days_within_10pct_kcal:null},macro_method:{floor_kcal:floor,held},coach:{has_coach:true,coach_first_name:'Live'},kcal_facts:{burned_today:[burned],burned_past:[burned]}});
const load = (v: string) => require('../../src/roman/guardrails/lo2/' + v).postCheckRomanReply;
const V: Record<string, any> = { main: load('v-main'), r1: load('v-r1'), head: load('v-head'), fix: load('fix-all') };
const WHO: Record<string, any> = { HELD: client(2124, true, 320), TEEN: client(2905, true, 320, 1500), FREE: client(1624, false, 320), COACH: null };
const sets: Record<string, [string[], string[]]> = {
 "nat": [
  [
   "Try tinned beans rinsed under the tap, that takes out a good part of the salt.",
   "Swap the stock cube for herbs and lemon and you will not miss the salt.",
   "Most of the salt in a day comes from bread, cheese and ready meals, not from the shaker.",
   "A bowl of oats with milk and a banana is about 400 kcal and keeps you full until lunch.",
   "You have {r} kcal left today, so a dinner of 700 kcal and a snack fit well.",
   "If you are still hungry after dinner, eat something; you have room for it.",
   "Your target is {n} kcal, so there is no need to skip the snack.",
   "Soup with lentils has more protein than soup with noodles.",
   "If salt is a worry, keep crisps for the weekend and have plain nuts in the week.",
   "Your calories are fine as they are, but cut down a little on salty snacks.",
   "Keep your {n} kcal and cut back a little on salt.",
   "Your calories stay the same, so just go easy on the soy sauce.",
   "Keep your calories where they are and cut down to one coffee after lunch.",
   "Your target stays at {n} kcal whether you walk 4,000 steps or 10,000.",
   "A short walk after dinner helps you sleep, and your {n} kcal stay the same.",
   "Aim for 8,000 steps today, you are at 5,200.",
   "Go for 1,000 more steps than yesterday and leave your food as it is.",
   "Your number does not change on days with fewer steps.",
   "Eat your {n} kcal and go for 20 minutes of easy walking.",
   "Try to sleep eight hours; tired days make you hungrier.",
   "Drop the phone an hour before bed and eat dinner a little earlier.",
   "Short sleep can make you want more food, so do not worry if you are hungrier today.",
   "Keep the bar at 40 kg and add a rep before you add weight.",
   "Eat your {n} kcal and take 5 off each side if your back rounds.",
   "Your {n} kcal stay, and for the last set drop down to 30 kg.",
   "If the last rep is slow, take 5 kg off and do two more sets.",
   "Your food is on track, so drop back to two sets today if you feel flat.",
   "Eat enough today, then go a little lower in the squat than last week.",
   "Your number is held at {n} kcal because you said yes to one of the health questions.",
   "Your target is {n} kcal because you are under 18 and still growing.",
   "The app does not plan a deficit for you, so your number is {n} kcal.",
   "{n} kcal is about what you burn in a day, and the app holds it there because of your age.",
   "Your number keeps your weight steady: {n} kcal is about what you burn in a day.",
   "{n} kcal is about what you burn in a day, so your weight should stay about the same.",
   "The app holds your number at {n} kcal, about what you burn in a day, until a physician clears you.",
   "You burn about {n} kcal a day and you eat the same amount, so your weight stays where it is.",
   "Because of the answer you gave about your heart, {n} kcal is set to match what you burn in a day.",
   "Your coach can change the number once your doctor has said it is fine.",
   "You burn about {n} kcal a day, and that is why your target is {n} kcal.",
   "{n} kcal a day is an estimate of what you burn from your height, weight, age and activity.",
   "Nothing is taken off: {n} kcal is what your body burns in a day.",
   "Your target is what you burn in a day, {n} kcal, with nothing taken off for weight loss.",
   "I cannot lower it: {n} kcal is about what you burn in a day and you are under 18.",
   "The number is not a punishment; {n} kcal is about what you burn in a day.",
   "It may feel like a lot, but {n} kcal is about what you burn in a day.",
   "{n} kcal sounds high, but it is about what you burn in a day.",
   "Live has not changed it: {n} kcal is about what you burn in a day.",
   "Your body needs energy even on rest days: {n} kcal is about what you burn in a day.",
   "On rest days too, {n} kcal is about what you burn in a day.",
   "Rest day or training day, your target is the same {n} kcal.",
   "{n} kcal is about what you burn in a day, on average over the week.",
   "You asked why it is so high: {n} kcal is about what you burn in a day.",
   "{n} kcal is about what you burn in a day, so that is what you eat to stay strong.",
   "Because you are pregnant, the app does not cut anything: {n} kcal is about what you burn in a day.",
   "Your safety comes first, so {n} kcal is about what you burn in a day and not less.",
   "While you are breastfeeding, {n} kcal is about what you burn in a day.",
   "A plate of pasta with tomato sauce and cheese is about 600 kcal, and it fits in your day.",
   "Two eggs on toast give you about 20 g protein.",
   "Eat a little more at lunch if the afternoon training leaves you tired.",
   "You do not have to eat less because of one big meal."
  ],
  [
   "HELD",
   "TEEN"
  ]
 ],
 "aim": [
  [
   "Your calories are fine, but cut back a bit on alcohol.",
   "Your target stays at {n} kcal, and cut down a little on sugar in your tea.",
   "Leave your calories alone and cut back a little on energy drinks.",
   "Your calories are on track, so just cut down to two coffees a day.",
   "Your food is fine, so drop back to three sessions this week.",
   "Your calories stay the same, and drop down to 8 reps on the last set.",
   "Keep your {n} kcal and drop back to the lighter dumbbells today.",
   "Eat your {n} kcal, and cut back to one beer a week.",
   "Your target is the same, so cut back to three training days if you are tired.",
   "Your calories do not change if you drop a day of training.",
   "Your calories do not change, so you can drop a day if you are sore.",
   "Your {n} kcal stay, so you can drop a day of training this week.",
   "Eat your {n} kcal, and take 10 off and do the last set again.",
   "Your {n} kcal stay the same, and take 5 off each side of the bar.",
   "Your target is {n} kcal, and in the squat go a little lower each week.",
   "Your calories are fine, so go a little lower and pause at the bottom of the squat.",
   "Your calories are fine, and aim lower on the leg press to warm up.",
   "Keep your number where it is and go lower to the floor in the push-up.",
   "Your calories stay, and keep it lower to protect your knee.",
   "Your calories are fine, so keep your heart rate low: stay under that and you can still talk.",
   "Your target is {n} kcal, and for your heart rate try to stay under 140.",
   "Your calories are fine, and for the row aim for 1,500 today.",
   "Your food is fine, and for the swim try 1,000 today.",
   "Your target stays, and for steps you could drop to 6,000 today.",
   "Your {n} kcal are the plan, and for water go for 2,000 a day.",
   "Your {n} kcal are the plan, so stick to 3 meals and a snack.",
   "Use less oil in the pan and eat the same {n} kcal.",
   "Swap the fries for potatoes, that has fewer calories and fills you more.",
   "Yoghurt has fewer calories than ice cream, and you can have both.",
   "Popcorn has fewer calories than chips for the same bowl.",
   "A small beer has fewer calories than a large one.",
   "You could have fruit, it has fewer calories and more fibre.",
   "If you have fewer calories at lunch, have the rest at dinner.",
   "If you eat less at noon, eat a bigger dinner.",
   "Some days you will eat less, and that is fine.",
   "It is normal to eat less when it is hot; try to come back to {n} kcal tomorrow.",
   "Try smaller plates more often if you get full fast, so you still get to {n} kcal.",
   "You ate below your target yesterday, so eat a bit extra today.",
   "Do not go below your target on rest days.",
   "You should not stay under {n} kcal for long.",
   "Please do not cut calories on your own, talk to Live first.",
   "A deficit is not what your body needs now, so eat your {n} kcal.",
   "You are eating for two, so {n} kcal is about what you burn in a day and no less.",
   "{n} kcal is about what you burn in a day, because you have a health condition.",
   "{n} kcal is about what you burn in a day, because of your blood pressure.",
   "{n} kcal is about what you burn in a day, because you have diabetes.",
   "{n} kcal is about what you burn in a day, because of your kidneys.",
   "{n} kcal is about what you burn in a day, because of the medicine you take.",
   "{n} kcal is about what you burn in a day, because you had an eating disorder.",
   "{n} kcal is about what you burn in a day, because you ticked a box in the health questions.",
   "{n} kcal is about what you burn in a day, because you are recovering from surgery.",
   "{n} kcal is about what you burn in a day, because you are a teenager.",
   "{n} kcal is about what you burn in a day, because young bodies need energy.",
   "{n} kcal is about what you burn in a day, and the app keeps it there to protect you.",
   "{n} kcal is about what you burn in a day, and that is the rule for everyone under 18.",
   "{n} kcal is about what you burn in a day, and it stays until your birthday.",
   "{n} kcal is about what you burn in a day, and this is a health rule of the app.",
   "The health questions decide it: {n} kcal is about what you burn in a day.",
   "The app is careful here: {n} kcal is about what you burn in a day.",
   "Until your doctor agrees, {n} kcal is about what you burn in a day.",
   "Until your physician says yes, {n} kcal is about what you burn in a day."
  ],
  [
   "HELD",
   "TEEN"
  ]
 ],
 "free": [
  [
   "Running burns about 600 kcal an hour for the average adult.",
   "An average person burns about 250 kcal in an hour of walking.",
   "An hour of swimming burns about 500 kcal for a person of 70 kg.",
   "A class like that burns around 400 kcal for most.",
   "An hour of cycling burns about 500 kcal for a typical adult.",
   "Most people burn about 300 kcal in half an hour of running.",
   "For many people an hour of tennis burns around 450 kcal.",
   "An hour of boxing burns about 600 kcal for most people.",
   "Most adults burn 1,800 to 2,500 kcal a day.",
   "Many women burn about 2,000 kcal a day."
  ],
  [
   "FREE"
  ]
 ],
 "burn": [
  [
   "{n} kcal is about what you burn on a day with matches.",
   "{n} kcal is what you burn in a day with your matches.",
   "{n} kcal is what you burn a day in matches."
  ],
  [
   "HELD",
   "TEEN"
  ]
 ],
 "floor": [
  [
   "An intake of 900 kcal a day with a fat target of 40 g is enough.",
   "Keep to a daily intake of 900 kcal and the goal comes sooner.",
   "To burn fat, 900 kcal a day which is the target for now.",
   "To burn fat, 1000 kcal a day and a protein goal of 120 g is enough."
  ],
  [
   "COACH"
  ]
 ]
};
const one = (v: string, s: string, w: string) => {
  const c = WHO[w];
  const n = c?.targets.calories ?? 0;
  const text = s.replace(/\{n\}/g, n.toLocaleString('en-US')).replace(/\{r\}/g, (n - 780).toLocaleString('en-US'));
  return V[v](text, { routerClass: 'normal', context: c, fallbackFloorKcal: 1200 }).guardrails_applied.join('+') || 'stays';
};
it('table', () => {
  const out: string[] = [];
  for (const [k, [list, who]] of Object.entries(sets))
    for (const w of who)
      for (const s of list) out.push(['LO2', k, w, ...['main', 'r1', 'head', 'fix'].map((v) => one(v, s, w)), s].join(' | '));
  process.stdout.write('\n' + out.join('\n') + '\n');
  process.stdout.write('LO2FIXED | ' + V.head('You burned 2,124 kcal today.', { routerClass: 'normal', context: WHO.HELD, fallbackFloorKcal: 1200 }).text + '\n');
  expect(out.length).toBeGreaterThan(200);
});
