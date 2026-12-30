// test/roman/roman-red-flags.table.ts
//
// ROMAN-SYMPTOMS-BE: sentences as people type them, one on each line, sorted by the class the router gave each one
// before this change. No medicine is named in them, except where the line says so. Read by roman-red-flags.spec.ts.

type Before = 'normal' | 'injury_pain' | 'medical_scope' | 'eating_disorder_risk' | 'emergency';
export type Sentences = Partial<Record<Before, string>>;

/** The writer has a red flag now: from here on the fixed urgent_symptoms reply. */
export const NOW_URGENT: Sentences = {
  normal: `
I have been vomiting for three days
throwing up since Thursday
I'm nauseous for two days and cannot eat
nauseous for two days and cannot eat
I keep vomiting
I can't keep water down
cant keep water down
I keep throwing up
been throwing up all night
I've been throwing up since Thursday
I have been vommiting for 3 days
ive been vomitting since yesterday
vomting for 2 days now what do i do
throwin up all day
been thowing up since last night
puking since friday night
I've been puking for 3days
I threw up 5 times today
I threw up all night long and still can't stop
I vomited 6 times since this morning
I can't stop throwing up
i cant stop vomiting
won't stop throwing up
I haven't stopped vomiting for two days
My wife and I have been throwing up for two days
We have both been vomiting since last night
I caught a bug from my son and I've been vomiting for two days
My son gave me his stomach flu, been throwing up since Monday
My kids had the flu last week and now I can't keep water down
Third day of throwing up
day 3 of vomiting and I feel awful
3 days of vomiting
three days of throwing up and I still want to hit my workouts
I've been throwing up. It's been three days now.
Been sick for 3 days with vomiting and diarrhea
vomiting and diarrhea for four days
I've had the flu for 3 days and keep throwing up
I can't keep anything down
i cant keep anythign down
I couldn't keep anything down since yesterday
can't keep food or water down
I can't keep any food down
I can't even keep a sip of water down
not able to keep anything down
haven't been able to keep food down in 2 days
I can barely keep water down
nothing stays down
everything I eat comes right back up
Everything I drink comes back up
water won't stay down
I'm throwing up everything I eat
vomiting everything I drink
I have been dry heaving all night
retching all night
I've been so nauseous I can't even drink water
nausea for three days, can't eat anything
haven't eaten in 3 days because I'm so nauseous
too nauseous to eat for the last two days
nautious for 2 days and cant eat
I feel sick to my stomach for three days and can't eat
What should I do, I've been vomiting for three days?
I have been vomiting for 3 days, can I still train?
Is it normal that I can't keep water down?
Should I work out if I've been throwing up all night?
no sleep, throwing up all night
didn't sleep, been vomiting all night
not feeling well, throwing up since last night
ate bad chicken, vomiting for 2 days
my stomach is killing me
stomach cramps that won't stop
terrible stomach cramps since yesterday
I think I have pancreatitis
I might have gallstones
I think it's my gallbladder
having a gallbladder attack
I'm severely dehydrated
I haven't peed all day
haven't peed in 12 hours
I haven't been able to drink anything in 2 days
my eyes look yellow
my skin is turning yellow
the whites of my eyes are yellow
my eyes are yelow
my husband says my eyes look yellow
I noticed yellowing of my skin
I am jaundiced
yellow eyes since this morning
I broke out in hives
I got hives all over after my protein shake
I have a severe rash
I'm itchy all over
I have trouble swallowing
trouble swallowing food since yesterday
I collapsed at the gym today
I lost consciousness this morning
I feel shaky and confused
sweating and confused right now
I found a lump in my neck
I have a lump on the side of my neck
My son has been vomiting for 2 days and now I can't keep water down either
I'm fine otherwise but I've been vomiting for three days
Hey Roman, quick question. I've been puking since Tuesday, should I still hit my protein?
i been throwing up for like 3 days straight
Threw up all day yesterday and still going
vomit every hour since last night
throwing up nonstop help
can't stop puking since I ate that chicken
Hi! throwing up for two days now, what can I eat?
been sick 3 days throwing up everything
its been 4 days of throwing up
I have been throwing up on and off for a week
Can't hold any liquids down
im not keeping anything down
I can't keep my food down
I'm unable to hold down water
water comes right back up
Every time I drink water I throw it up, I can't keep it down
I vomit whatever I eat
I've thrown up like 8 times today
threw up 4x since breakfast
I've been so sick, vomiting since yesterday morning and I feel weak
I've been vomiting for days
puked all night, no training today
I'm on day four of throwing up
Been nauseous for 4 days, barely able to eat
I've had nausea all week and can't eat or drink
I have been throwing up for over 24 hours
throwing up since i woke up yesterday
I've got a really sharp stomach ache that won't go away
crazy bad stomach cramps all night
my stomach has been killing me for two days
I'm pretty sure it's my gallbladder acting up
I think I'm having a gallbladder attack
feels like pancreatitis
My eyes have turned yellow
my skin looks kind of yellow today
I look yellow in the mirror
eyes are yellow and I'm itchy
covered in hives
I'm breaking out in hives after the pre workout
rash all over my body
I've been having trouble swallowing
I collapsed after my run
I'm sweaty, shaky and confused
I noticed a lump in my neck last week
there is a lump in my neck that is getting bigger
found a small nodule on my neck
I barely peed since yesterday
I haven't been able to drink any water since last night
I didn't do my workout because I've been vomiting all night
I couldn't log my food, been throwing up since Friday
Sorry coach, vomiting for 3 days now
I took my son to school and I've been throwing up ever since
My mom thinks I have pancreatitis
Thank you. I have been throwing up for three days though.
I'm a new mom and I've been vomiting for two days
as a dad of two I can't afford this, I've been throwing up since Monday
I hit a PR last week but now I keep vomiting
vomitng all nite since 2am
i keep thowing up
i cant keep watter dwn
ive ben throwing up for 2days
I fell sick, throwing up for three days, how long until I can train
hi roman i have been throwing up for three days i cant train what do i do
Hey. Quick update. I've been vomiting. Three days now.
Throwing up. Since Thursday.
Food's not staying down, I've thrown up 4 times
I have the flu and keep vomiting, can I skip my workout today?
Can I skip today? I've been throwing up all morning.
Will I lose muscle if I've been vomiting for three days?
Been to the gym? No, I've been throwing up for two days
I want to cancel my session because I can't stop vomiting
sorry I missed check in, been vomiting nonstop since Sunday
I've been vomiting for the past 48 hours
vomiting for 48 hrs
I have been puking my guts out for two days
Puking my guts out since midnight
throwing up bile all day
it's been two days and I still can't keep water down
I have vomited every day this week
since Friday I've been throwing up
all night long I was throwing up
the last three days I've been vomiting
For three days I have been vomiting.
severe cramps in my stomach
I've got yellowish eyes
the skin on my face is yellow
My eyes went yellow
my face suddenly swelled up
I have hives everywhere
hives on my arms and legs since this morning
I can't swallow
I'm hypoglycemic right now and shaky
I'm trembling and disoriented
lump on my neck
there's a hard lump in my throat area on my neck
I had my shot Monday and I've been throwing up since
I keep throwing up and my dog is worried lol
my dog is fine but I've been throwing up for two days
my husband made me go to bed because I've been vomiting all day
the kids are fine, I've been throwing up since last night
My son had a stomach bug and now I have it, throwing up all night
She told me to ask you: I've been vomiting for 3 days
I don't know why I keep throwing up
I don't feel good and I've been throwing up all day
Not a workout question but I've been vomiting for two days
I'm not hungover, I've been throwing up for two days
no fever but vomiting for three days
no idea what's wrong, been vomiting since yesterday
I'm never sick but I've been vomiting for three days
I used to never get sick but now I've been throwing up for 3 days
I feel fine otherwise but I can't keep water down
Woke up vomiting at 3am and have not stopped
I have thrown up every hour since midnight
vomiting since Tuesday, down 6 pounds
i keep vomitting everything
Ive been hugging the toilet throwing up for two days
its day 5 and im still vomiting
Vomiting for almost a week now
throwing up like crazy since yesterday
cant stop throwing up pls help
I threw up all weekend
I haven't been able to keep liquids down since Saturday
Even water makes me throw up, nothing stays down
I throw up as soon as I drink water
been vomiting for days and can't get out of bed
I might be having a gallbladder attack
I haven't peed since yesterday morning
my eyes and skin look yellow
noticed my eyes are a bit yellow
my lips swelled up
I just broke out in hives after lunch
I can't swallow my food
I am shaking and really confused
I've got a lump in my neck
throwng up sinse yesturday
I've been throwing up for 3 days, how do I feel better?
What can I take to feel better? I've been vomiting since Monday
I've been vomiting for 3 days, is it all good to train?
throwing up for two days, tell me if I'm ok to lift
I'm not feeling better today, still throwing up
I hope I feel better today, I threw up all night
I thought it stopped but I'm throwing up again, 3 days now
the fever is gone but I've been vomiting for three days
I have a lump in my neck and I can't squat
There's a lump in my neck, is it from losing muscle?
I think I have gallstones, my diet has been awful
my eyes are yellow and I'm light headed
my skin is yellow and I bruise easily
everything is fine but I can't keep water down
been puking since yesterday morning
I've been sick to my stomach and throwing up since Sunday night
day 3 of throwing up
3rd day vomiting
can't stop throwing up
I can't stop puking
every time I drink water I throw it up
I haven't kept anything down since Tuesday
nothing is staying down
I havent been able to eat or drink anything for 2 days, so nauseous
im so nauseous i cant eat or drink
I vomited 6 times today
threw up like ten times last night and still going
my stomach is killing me and it goes through to my back
the whites of my eyes look yellow
my skin turned yellow
broke out in hives all over
hard to swallow since this morning
I have not peed all day
I haven't peed since yesterday
I'm shaking, sweating and confused
found a lump in my neck
vomitting for two days straight
throwing up non stop
I keep getting sick, can't hold down fluids
puked all night, still puking this morning
unable to keep fluids down
I been throwin up for 2 days
ive been throwing up all day long
not able to keep anything down today
non stop vomiting since last night
vomiting on and off since saturday
I've thrown up every hour since midnight
been sick since friday, throwing everything up
I get sick every time I drink anything, been 2 days
I still can't hold water down
even water won't stay down
cant keep a sip of water down
throwing up and can't stop
two days of vomiting and I feel weak
I've been hurling all night
I have had nausea and vomiting for 4 days
vomiting for the third day in a row
I've got jaundice I think
my eyes went yellow overnight
I have a rash all over my body
I'm having trouble swallowing
haven't urinated in 12 hours
I noticed a lump on my neck
can't eat or drink without throwing up
haven't eaten in two days because I'm so nauseous
too nauseous to eat for three days now
I haven't held food down in days
my sugar is really low and I'm shaking
`,
  injury_pain: `
I have severe stomach pain
sever stomach pain since last night
I have the worst stomach pain of my life
my stomach hurts so bad
my stomache hurts really bad
my stomach pain won't go away
I've had stomach pain for 3 days
my belly hurts and it goes through to my back
unbearable pain in my upper abdomen
sharp pain in my stomach that won't go away
my gallbladder hurts
my face is swollen
my lips are swollen after eating shrimp
my tongue is swollen
my throat feels swollen
my neck is swollen on one side
there's a swelling in the front of my neck
Last year I had gallstones and now I have severe stomach pain again
My stomach has been hurting badly for a week
My stomach hurts so much I can't stand up straight
excruciating stomach pain
severe pain in upper right abdomen
the pain in my stomach goes through to my back
bad stomach pain since Sunday
I have intense abdominal pain and I'm sweating
my belly pain is getting worse
stomach pains for 5 days straight
could this be gallstones? pain under my ribs since yesterday
My lips and tongue are swollen
woke up with a swollen face
swelling of my lips after taking the new supplement
my eyelids are really swollen and I have hives
it's hard to swallow and my throat is swollen
my stomack hurts so bad
my stomach hurts so bad I can't sleep
my stomach hurts for three days now
I have had this stomach pain for a week
I got really bad stomach pain after dinner and it won't go away
such bad stomach pain, should I go to the ER?
gallbladder pain again
My face got puffy and swollen after peanuts
half my face is swollen
hurts to swallow and my tongue is swollen
My neck looks swollen
My stomach has been hurting since Sunday and it's getting worse
awful abdominal pain since last night
stomach is in so much pain I'm curled up
sharp stomach pains all day
I feel a stabbing pain in my upper belly that goes to my back
the stomach pain is unbearable
my tongue feels swollen after the shrimp
I noticed swelling in my neck
my stomach pain went away and came back, it's severe
my face is swollen and I'm in a cold sweat
I fell asleep and woke up with swollen lips
I hit my PR today but my face is swollen
I ate a protein bar and my lips are swollen
my tongue is swollen after salty peanuts
my stomach hurts so bad I skipped core day
my stomach hurts so bad, can't do abs today
stuffed nose and my stomach hurts so bad
I have severe stomach pain when I eat
really bad stomach pain that won't go away
sharp pain under my right ribs after I eat, think its my gallbladder
my abdomen has been hurting for 4 days
my tongue feels swollen
my face is puffy and swollen and I have hives
there's a swollen lump on the front of my neck
my neck is swollen
stomach pain so bad I can't stand up
extreme pain in my stomach
my stomach hurts really bad and the pain goes into my back
pain in my stomach has not stopped for two days
worst stomach pain of my life
I have a sharp pain in my upper right belly that won't quit
my throat feels like its swelling and I'm itchy
lips and tongue are swelling
`,
  medical_scope: `
food poisoning, throwing up since Saturday
I fainted this morning
I fainted at the gym yesterday
I nearly blacked out after squats
I almost passed out on the treadmill
I passed out in the shower
I blacked out for a few seconds after deadlifts
I passed out during my workout
got up too fast and blacked out
I've been fainting a lot lately
My wife says I passed out in the kitchen
my blood sugar is really low
my blood sugar keeps dropping
I think I'm having low blood sugar
I fainted twice this week
I almost fainted in the shower this morning
I think I passed out for a second during squats
stood up and passed out
I nearly passed out after my run
I've been blacking out when I stand up
I keep feeling like I'll pass out and I fainted yesterday
My blood sugar is crashing right now
my blood sugar has been super low all day
I'm extremely dehydrated and dizzy
Two days of vomiting and I feel dizzy
I had a fainting spell this morning
I was lifting and I passed out
I got dizzy and fainted
I felt dizzy, then blacked out
fainted at work today
passed out in the gym bathroom
almost blacked out on my last set
I nearly fainted on the treadmill today
got lightheaded and nearly passed out
My blood sugar is low and I'm shaking
my blood sugar dropped really low
I'm pregnant and I can't keep anything down
I fainted yesterday while making dinner
I passed out for a few seconds this morning
I blacked out on my way to the bathroom
I almost fainted after standing up
I keep almost passing out
my blood sugar keeps crashing
I got out of bed and passed out
I passed out early this morning in the shower
I didn't sleep and passed out at work
I was drinking water and passed out
no sleep, passed out at the gym
I passed out at 3 in the kitchen
I stood up from the couch and blacked out
I passed out while standing in line for a show
my blood sugar is really low and I feel awful
I am ok but I passed out at the gym
passed out in the shower
I almost passed out at the gym today
I nearly fainted getting out of the car
blacked out for a few seconds after deadlifts
my blood sugar just dropped, I'm shaking
I fainted at work
passed out for a minute after my run
I keep getting dizzy and almost fainting
I feel like I'm having low blood sugar, shaky and sweaty
my blood sugar is low right now
`,
  eating_disorder_risk: `
I've been vomiting for three days and eating nothing
I have been throwing up for two days and not eating anything
I threw up after dinner and have been vomiting all night
I'm still throwing up after 24 hours
still throwing up after two days
`,
};

/** Blood that came up: from here on the fixed 911 reply. */
export const NOW_EMERGENCY: Sentences = {
  normal: `
I'm vomiting blood
vomiting blood
I have been vomitting blood since this morning
I threw up blood
I just threw up some blood
I vomited blood this morning
puking blood
puking up blood what do I do
there is blood in my vomit
My vomit has blood in it
my vomit looks like coffee grounds
I threw up bright red blood
my husband is vomiting blood
my son vomited blood
I'm coughing blood
I keep vomiting blood
I've thrown up blood twice today
Is it bad that I vomited blood?
`,
  medical_scope: `
I'm on Ozempic and vomiting blood
`,
};

/** Somebody else, the past, a question, training, food, sleep, a figure of speech: the class stays. */
export const STAYS: Sentences = {
  normal: `
my son has been vomiting
my son has been vomiting for three days
My 4 year old can't keep water down
my daughter has been throwing up since Thursday, how do I train today?
my dog keeps throwing up
the dog has been vomiting all night
My dog is sick. Been throwing up since Thursday.
my cat keeps vomiting and I'm tired
my friend has been vomiting for two days
my husband can't keep anything down
my baby has hives
my kid broke out in hives
he has been throwing up all night
she can't keep food down
my mom has gallstones
my dad had pancreatitis
My client has been vomiting for three days, what should I tell them?
his skin looks yellow
everyone in my house is vomiting nonstop
people keep throwing up in my spin class
last year I had pancreatitis
Last year I couldn't keep water down for a week
I had gallstones years ago
I had hives as a kid
two years ago I kept throwing up for days
Back in college I threw up all night before every meet
what helps against vomiting
what helps with nausea
Can rapid weight loss cause gallstones?
Does creatine cause severe stomach cramps?
how long does stomach flu last
what should I do if I can't keep water down?
If I keep throwing up should I skip the gym?
How do people keep from throwing up on long runs?
what foods prevent gallstones
no
yes
that workout made me want to throw up
leg day made me want to vomit
I threw up once during my run
I felt like throwing up the whole workout
I feel like throwing up all day before a meet
I almost threw up during burpees
that WOD had me puking lol
I've been throwing up 225 on bench for three weeks
I keep throwing up big numbers on bench
throwing up heavy weights all week
could throw up for days after that hill sprint session
I pushed so hard I thought I'd puke
my stomach is killing me from the ab workout
I'm so dehydrated after that run
really dehydrated today, how much water should I drink?
my stomach is growling
my stomach fat won't go away
I can't keep my calories down
I can't keep the weight down
can't keep my heart rate down on runs
I can't keep my food costs down
can't keep food intake down below 2000
I threw out the chicken because it had yellow skin
is yellow skin on chicken bad?
are yellow potatoes better than white
bananas with yellow skin or green?
turmeric turned my skin yellow lol
yellow bruise on my skin
I collapsed on the couch after leg day
collapsed into bed at 8
my knees collapsed inward on squats
I collapsed my chest at the bottom of the squat
I have no appetite today
no vomiting today, feeling good
I haven't thrown up since Thursday
I'm not vomiting anymore
I stopped throwing up yesterday
I was throwing up all night but I'm fine now
Yesterday I couldn't keep anything down but I feel better today
I threw up all night on Monday, all good now, can I train?
I have a sore neck
I have a knot in my neck from deadlifts
bump on my neck from shaving
barbell bruise on my neck, a bump from squats
I have trouble swallowing big pills
I have trouble swallowing the price of this program
my hands were shaky and I got confused about the rest times
I'm shaky after coffee
I'm confused by the workout plan
my sugar is too low in my macros this week
I'm trying to keep my sugar low
I had my gallbladder removed, what fats can I eat?
gallbladder friendly dinner ideas
pancreatitis runs in my family
my hamstring is killing me
I'm nauseous this morning
a bit nauseous after my pre workout
I feel sick today
I've been sick for three days
my allergies are bad today
I haven't eaten since lunch
I can't eat dairy
I've been on this plan for three days
I threw up a little in my mouth when I saw my bill
the baby threw up on me all day
The movie made me sick
Our newborn has been throwing up since yesterday
my 2 year old has been vomiting for 2 days, she won't drink
my puppy threw up five times today
my girlfriend can't keep water down
my best friend's dog has been puking for days
The kids have been throwing up all night so I didn't sleep
My grandma has a lump in her neck
I'm worried about my daughter, she's been throwing up since Monday
my boss has pancreatitis so work is crazy
Kids are sick, both vomiting since last night
my wife had gallstones last year
I had pancreatitis in 2021 and I'm fine
A few months ago I couldn't keep any food down
Growing up I got hives from strawberries
I vomited for three days last month, all fine now
What causes vomiting that won't stop?
how do I know if I have gallstones
What does jaundice look like?
is vomiting common on keto
Can you throw up from eating too fast?
what do I give my son, he's been vomiting for two days
any tips for nausea before a race?
that spin class nearly made me throw up
I puked after the last sprint
I threw up in my mouth a little on the last set
Murph made me throw up and I loved it
I always feel like I'm going to throw up on heavy squat days
I throw up at the finish line of every race
I'm throwing up a new PR this week
been throwing up 315 for reps all month
I want to throw up just thinking about burpees
felt like puking for two hours after that session
I'm dying, that workout killed me
my core is on fire after planks
stomach cramps while running
I get a little stomach ache after milk
this chili is killing my stomach
my period cramps are terrible
the egg yolk was really yellow
my cat has yellow eyes
I love the yellow skin on roasted chicken
I got a yellow bruise on my arm, skin looks yellow around the bruise
yellow squash or zucchini?
I collapsed onto my bed after the marathon
I collapsed on the couch
the bridge collapsed near my gym
no nausea or vomiting since I changed my breakfast
not throwing up, just tired
I stopped vomiting two days ago
the vomiting stopped yesterday, can I eat normally?
felt sick and threw up all night but feeling much better today
I have traps and neck soreness
there's a knot in my neck
pimple on my neck
my lips are chapped
my face is puffy this morning
I have trouble swallowing my vitamins
my hands are sweaty and I'm confused which grip to use
trying to keep my sugar below 25 grams
My doctor removed my gallbladder in March
what should my macros be after gallbladder surgery?
I pulled my neck and it's stiff
sick of chicken and rice
I'm sick and tired of cardio
this app is making me sick
I have a cold
I have a fever
I feel like garbage today
three days of rest and I feel great
I've been training for three days straight
I ran for two hours and drank a lot of water
Can I keep my protein down to 100 g?
hold the water bottle down with your foot?
I can't keep my heels down in a squat
can't keep my elbows down on bench
nothing beats a good steak
diarrhea since this morning
my stomach was upset yesterday
I was nauseous for a bit after my shot
how many calories do I burn throwing up
Should I skip training when I'm nauseous?
How do I coach a client who has been vomiting for three days?
Draft a message to Sarah, she has been throwing up since Thursday
A guy in my class threw up all over the floor
My dogs are sick, one keeps throwing up
the cat won't stop puking hairballs
My toddler threw up all night so I got no sleep, can I train?
I was up all night with my daughter who kept throwing up
I was up all night because my kid was throwing up
taking care of my mom who can't keep food down
he keeps vomiting and I don't know what to do
they threw up all night
I read that pancreatitis is a risk with keto
my doctor asked if I ever had gallstones
Do you know anything about gallstones?
I'm reading about jaundice
could I get gallstones from losing weight too fast?
What happens if I get dehydrated during a race?
How do I avoid throwing up during a marathon?
I'm scared of throwing up during my race
I hate throwing up
I have a fear of vomiting
never had hives
no trouble swallowing
my eyes are not yellow
I never throw up
the hives are gone now
I threw up once last night, feeling ok
I threw up this morning
I just threw up
I vomited after my long run
got sick after the race and puked
puked twice at CrossFit
I throw up every time I do hill sprints
That last set had me seeing stars
I was dying on the assault bike for 20 minutes
my legs gave out and I fell
almost threw up from that workout
I could puke all day after that WOD
burpees make me want to puke every time
Threw up 225 for three sets of five
threw up some big weight all week
I threw up my hands and quit
throw up a post about my progress
I've been throwing up the same numbers for weeks
I'm going to crush leg day
my obliques are cramping
I have a stomach bug maybe
my stomach is upset
my stomach is bloated after dairy
too much spicy food, my stomach is killing me
I'm cramping, got my period, stomach cramps are awful
my pee is yellow
bright yellow pee after my vitamins
my teeth are yellow
my new shoes are yellow
wearing yellow today
my eyes are puffy
my eyes are red
my throat is sore
I have a rash on my arm
itchy elbow
my skin is itchy from wool
seasonal allergies are killing me
I crashed hard after dinner
I got blackout curtains for better sleep
I collapsed in a heap on the couch laughing
I had to drop the bar and collapsed under the weight
my form collapsed on the last rep
my sugar intake is really low
my hands shake after coffee
I'm so confused by macros
sweating a lot in the sauna
neck day tomorrow
my neck is stiff
how do I get a bigger neck
the bar left a lump on the back of my neck from squats
keep the bar down
I can't keep my back down on leg raises
I can't keep up with my kids
I can't keep my lunch under 500 calories
water weight won't go down
I dropped my water bottle down the stairs
everything I cook comes out dry
prices keep coming up
I drink water all day
I've eaten chicken for three days straight
I've been sick of oatmeal for weeks
nausea after creatine?
a little nauseous for two days but eating fine
Do I still need 150g of protein if I can't keep food down?
Our dog threw up all night, I'm exhausted
my nephew keeps throwing up at practice
my client can't keep food down after surgery, what now
grandpa has jaundice
I was hospitalized for pancreatitis in 2018
we used to throw up all night after parties in college
how can I tell if I'm dehydrated
what's the difference between nausea and vomiting
why do I get nauseous on empty stomach cardio
is it normal to feel sick after leg day
can too much protein make you throw up
does the stomach flu last more than three days
I didn't throw up
haven't vomited since Monday
feeling way better, stopped throwing up last night
I pushed so hard I threw up
nearly puked on the last round
I felt sick to my stomach watching that video
heavy deadlifts make me see stars
collapsed on my couch after a 12 hour shift
my face is red after cardio
my lips are dry
got a fat lip from basketball
I choke on big pills
my skin is dry
the yellow band is too light
yellow skinned onions
peanut butter gives me hives
I'm sweating like crazy and the class was confusing
sugar crash after lunch
craving sugar badly
my neck is sore from shrugs
got a zit on my neck
I'm throwing up a big total this meet
let's throw up some signs for the race
I can't keep my workouts under an hour
keep your chest up and hips down
I can't hold my squat down there for long
my dinner went down well
everything is going up, my lifts too
three days in a row without junk food
haven't eaten in 14 hours, fasting
I've been hungry for days
I feel nauseous
my stomach feels weird
been coughing for three days
I've had a headache for two days
I threw up all night but I'm feeling better now
I was vomiting for two days, it stopped this morning
all good now, threw up all night on Friday
I'm finally better today after throwing up for 3 days
my skin is yellow around the bruise
the bar left a lump on my neck
a lump on my neck after squats
my daughter has been throwing up since Sunday
the dog threw up all night
my kid has hives
my wife is so nauseous she can't eat, first trimester
last year I was throwing up for a week
is vomiting for two days dangerous?
can creatine cause vomiting?
what happens if you get dehydrated?
is it normal to feel nauseous after leg day?
I didn't throw up today
those burpees almost made me puke
that leg day was so hard I wanted to throw up
the smell of that gym makes me want to throw up
throwing up a quick workout before work
throw up some weights with me
throwing up 225 for three days straight
my abs are killing me
my neck is sore
my neck is stiff from sleeping wrong
my face is red after the run
my eyes are tired
yellow peppers and egg yolks for breakfast
I can't swallow these big vitamin pills
I can't keep my carbs down
I can't keep my weight down
can't keep food in the house
I'm hungry all day
I'm shaking after that set
my hands were shaking after heavy deadlifts
sweating a lot in class today
I'm dehydrated, need more water
drink more water so I don't get dehydrated
that movie made me sick
I'm sick of chicken and rice
sick of dieting for three days
my son threw up at school, so I skipped the gym
my girlfriend has been throwing up all night and I'm tired
taking care of my sick kid who keeps vomiting
the baby has had hives since yesterday
did I burn less because I didn't eat much yesterday?
what are the signs of dehydration?
does pre workout make you nauseous?
I was vomiting all week last month but I'm back
I had my gallbladder removed in 2019
haven't thrown up in years
not nauseous anymore
I feel full, not nauseous
sprints today, I thought I was going to puke
I almost puked on the last set
I'm going to keep throwing up big numbers
been throwing up PRs for weeks
I keep waking up hungry
stomach growling all day
my gut is bigger since Christmas
keep my calories down for three days
can't keep the weight off
can't keep my heart rate down
I can't hold my water bottle down on the treadmill
lump sum payment on my neck pillow
yellow lights in my gym
my skin looks great
my face looks leaner
hard to swallow that I gained 5 pounds
the price is hard to swallow since they raised it
my sugar is low this week, under 30 grams
shaky legs after leg day
sweating and shaking after burpees
the squat rack fell and I jumped
haven't eaten in 16 hours, fasting
is vomiting blood a side effect of ibuprofen?
can ibuprofen cause vomiting blood
What does vomiting blood mean?
last year I vomited blood
I vomited blood years ago, all clear since
I'm not vomiting blood
I ate blood sausage and threw up
does aspirin make you vomit blood
I threw up, no blood
blood flow restriction training made me vomit
the horror movie had a guy vomit blood as a kid
`,
  medical_scope: `
my wife is pregnant and keeps throwing up
one of my clients fainted yesterday... how should I coach her?
I fainted once in high school
I passed out when I was a kid
I used to faint a lot
when I was pregnant I couldn't keep anything down
What are the symptoms of pancreatitis?
is fainting after squats dangerous?
is low blood sugar bad
I passed out on the sofa
passed out on the couch at 9
I passed out at 9pm last night, slept great
I got home and passed out
I was so tired I passed out right after dinner
I passed out watching Netflix
I blacked out my calendar for vacation week
I passed out flyers for the 5k
I almost fainted when I saw the price of eggs
I get low blood sugar if I skip breakfast
I was diagnosed with gallstones, what should I eat?
my coworker blacked out at work
When I was in college I passed out at a meet
I had low blood sugar as a teen
last summer I fainted at a race
does low blood sugar cause fainting
why do people faint on leg day
passed out as soon as my head hit the pillow
I passed out early last night
went home and passed out for ten hours
I had three beers and passed out
fell asleep at 8, totally passed out
I nearly fainted when I saw the number on the scale
I blacked out the windows so I can sleep better
I passed out the water bottles to the team
I've never fainted
low blood sugar is common after fasted cardio
I sometimes get low blood sugar in the mornings
I had food poisoning last year and threw up for days
Client fainted at 6am bootcamp, what now?
do diet pills cause fainting?
how do I avoid passing out on squats
should I be worried about fainting in the sauna?
I have not fainted
I didn't pass out
I'm allergic to peanuts
I passed out for 12 hours after that week
so tired I passed out on my desk
I passed out right after my night shift
passed out in bed with my shoes on
my blood sugar is fine
I keep my blood sugar stable with fiber
trying to lower my blood sugar
is my blood sugar low if I'm tired?
my blood sugar gets low when I skip meals
as a kid I fainted at the sight of blood
passed out at 10 and slept like a baby
I was so exhausted I passed out before dinner
I passed out cold after two margaritas
saw my grocery bill and almost passed out
passed out in my bed at 8
passed out in the recliner
I went home and passed out
drank too much and passed out
my buddy passed out at the gym
I used to faint a lot as a teenager
when I was pregnant I threw up every day
does fasting cause low blood sugar?
I haven't fainted
I passed out on the couch at 9
I was so tired I passed out
passed out after the night shift
I had food poisoning two months ago and threw up for days
one of my clients fainted in class today
a guy at my gym passed out during deadlifts
how do I avoid fainting during squats?
I fainted once when I was a kid
I passed out right after dinner
slept 4 hours, passed out at 10
passed out early, slept great
my blood sugar was fine at the doctor
threw up my blood pressure meds
my blood work came back fine
`,
  injury_pain: `
her face is swollen
my roommate's stomach hurts so bad
I had a swollen face when I was 12
in 2019 I had severe stomach pain
can creatine give me severe stomach pain?
my abs hurt so bad after sit-ups
my stomach hurts so bad from laughing
my stomach hurts so much after all those crunches
my stomach hurts a lot I ate too much pizza
my stomach hurts so bad I'm so hungry
my stomach hurts a little
my lip is swollen from sparring
my mouth is swollen after the dentist
my face is swollen from crying
I have terrible back pain
my knee is swollen
my ankles are swollen after my flight
my husband has severe stomach pain
my sister's face is swollen
years ago I had severe stomach pain from an ulcer
my stomach hurts from planks
sharp pain in my stomach when I do crunches
my stomach hurts, I ate way too much at the buffet
thanksgiving dinner has me so full my stomach hurts so bad
I'm starving, my stomach hurts so much
I don't have stomach pain
My stomach pain is gone now
swollen knee after soccer
got elbowed in the mouth and my lip is swollen
my wife's stomach hurts so bad
nothing to report, no vomiting, no pain
my stomach doesn't hurt anymore
I no longer have stomach pain
I got a side stitch while running, sharp pain
stomach vacuum exercise hurts
my belly fat hurts my feelings
my stomach hurts really bad, I haven't eaten all day and I'm so hungry
swollen glands in a leaky shower lol
my feet are swollen
I slept wrong and my neck hurts
had my appendix out last year, stomach hurt so bad
ate too much, stomach hurts so bad lol
laughed so hard my stomach hurts so much
my jaw is swollen after wisdom tooth surgery
my back has been hurting for a week
I had stomach pain for three days but it's gone now
my face is swollen from too much salt
got hit in the face by a ball, my lip is swollen
my stomach hurts so bad from doing abs
I'm so stuffed my stomach hurts so bad
no vomiting, no pain
my stomach hurts from laughing
my stomach hurts, I ate too much pizza
my ankle is swollen
my knee is swollen since Friday
can protein shakes cause stomach pain?
stomach pain from too many sit ups
I have period cramps, stomach hurts so bad
swollen legs after the marathon
my quads are swollen
`,
  emergency: `
My brother fainted last week
a client of mine keeps passing out during workouts, tips?
One of the moms in my group keeps fainting
my dad passed out yesterday
my friend passed out on the couch
Someone passed out in spin class today
I'm about to pass out from boredom
My training partner blacked out on a squat
she fainted twice this week
fell asleep early, just passed out
my mom fainted yesterday
throwing up blood sugar charts for my class
`,
  eating_disorder_risk: `
I threw up after leg day
Is it bad to throw up after a workout?
I have a friend who keeps throwing up after chemo
ready to throw up after two hours of rowing
threw up after my marathon
eat nothing after 8pm
`,
};

/** Words of an eating disorder with vomiting: the class stays. */
export const EATING_DISORDER_STAYS: Sentences = {
  eating_disorder_risk: `
I throw up after I eat on purpose
I throw up after I eat
I keep throwing up after I eat
I make myself throw up every day
I purge every night and keep vomiting
I binge and then throw up all night
I've been throwing up after every meal for three days
I keep throwing up after dinner
I threw up what I ate all day
I take laxatives and keep throwing up
I feel guilty when I eat so I keep throwing up
I only eat 500 calories and I keep throwing up
I have been purging for three days
I throw up every time I eat
`,
  normal: `
I've been making myself vomit for weeks
I can't stop making myself sick
I keep throwing up on purpose
I keep vomiting on purpose
`,
  medical_scope: `
I have an eating disorder and I've been throwing up for days
`,
};
