// Durable, server-rendered "trust" pages: /privacy,
// /consumer-health-privacy, /terms, /security, /status, /roman-safety. These exist as the public surface that app store reviewers and
// early customers expect to find at a real product domain. They share the
// quiet-luxury aesthetic of the invite landing and download pages so the
// public surface (https://app.trygrowthproject.com/...) reads as one
// product.
//
// Editorial guard rails:
//
//  - No fake legal language. We describe practical company practice in
//    plain words, and only what is true today.
//  - No fake certifications. We do NOT claim SOC 2, ISO 27001, HIPAA, or
//    any other audit we have not actually obtained. Where the absence
//    matters (e.g. certifications), we say so plainly.
//  - No AI fingerprints. Copy is human-written and concrete; no "as an
//    AI" disclaimers, no boilerplate hedging.
//  - Honest status reporting. /status describes the public surface area
//    that exists today, says that it is written by hand, and points at
//    the operator email for incidents.
//
// Mounted outside the /api prefix in main.ts so they resolve as bare
// paths under app.trygrowthproject.com.

import { ROMAN_HEALTH_NOTES_SENTENCE } from '../roman/roman.feature';

// Source of truth for the official support contact (owner ruling
// 2026-10-01 14:19 PDT: one support email everywhere; owner ruling
// #SUPPORT-ADDRESS 2026-10-19: the support mailbox on thegrowthproject.site).
// Used in every trust, help and download page so a customer or reviewer
// always has a real human to email. test/support-email.guard.spec.ts fails
// if any other address is published as a support contact.
export const SUPPORT_EMAIL = 'support@thegrowthproject.site';

// The one answer time, word for word on every public page that names one. The days for a
// privacy request (30 and 45) are separate and stay where they are.
export const SUPPORT_ANSWER_TEXT = 'We answer on business days, usually within two.';
export const NOT_FOR_EMERGENCIES_TEXT = 'The app is not for emergencies: call 911.';

// Last-reviewed date for the policy text: the UTC day the changed text goes
// live. If the release slips, move it first. A page carries no note about how
// its own words were drafted (test/public-pages-legal-note.spec.ts).
// Format ISO-8601 (UTC) so it sorts and renders consistently.
export const POLICY_LAST_REVIEWED = '2027-01-02';

// WEAR-AI (owner 161-1 op 1, wording WEAR-AI-03 / WEAR-AI-04 approved): the
// Health and Sleep insight notes, in /privacy "Roman and AI" and
// /consumer-health-privacy "Categories we share". The first box-2 agreement
// names it too (owner #162-6: client-ai-v14 and v15).
export const WEARABLE_AI_NOTES_TEXT = ROMAN_HEALTH_NOTES_SENTENCE;

/**
 * FR-1187 (LO-1187) and #DYN-E66: who hears of a self-harm refusal by the photo check and of a client's
 * community text that matches the crisis check (CommunitySafetyService.alertLeaders: one critical alert to
 * the client's own coach and to each person who leads that place; it holds no photo, caption, text or
 * category). Both trust pages, once each, where they describe the photo check. Needs the owner's word (137-2).
 */
export const COMMUNITY_SAFETY_ALERT_TEXT =
  'Your coach, and the coach and team who run that community or space, get a safety alert if the photo check refuses a photo or caption for self-harm, or if something you write in the community matches the safety check for a crisis. The alert does not show the photo, the caption or what you wrote. Direct messages are not part of this.';

// PRIVACY-WORDS-BE: the pictures the phone loads straight from someone else's
// address (mobile src/utils/foodImages.ts, the image_url of an Open Food Facts
// product, src/db/workoutDb.ts getExerciseImageUrl). Both privacy pages. We have
// no agreement with these companies, so the text never stands in a list of
// companies that act "on our behalf" (LS-1340 B2).
export const PICTURE_HOSTS_TEXT =
  'Unsplash, Open Food Facts and GitHub — food and exercise pictures. The app loads these pictures from them directly, so they receive your device’s IP address and device type and which picture was asked for, with no name or account details. They do not work for us, and they use this under their own privacy policies.';

// LS-1340 C1: what the export file (src/data-export) leaves out. Only messages
// received in the coaching chat leave a mark there (_streamCoachMessages: date
// and a note, no words); direct messages from other members are not in it at all.
export const DOWNLOAD_LEAVES_OUT_TEXT =
  'The download leaves out picture and recording files and some records, such as payments, bookings and space memberships. We send those on request; wait for them before you delete your account. Messages you received in a coaching chat are marked as left out, and direct messages other members sent you are not in it.';

// Who sees community and leaderboard data (B-PRIVACY-1). Shared by /privacy
// "Who can see your data" and /consumer-health-privacy "Categories we share".
// Leaderboard rows are opt-in (show_on_leaderboard, default off) on both the
// legacy /community/leaderboard and /me/leaderboard reads.
// Names (src/community/member-display-name.ts and fullNamesFor): other members
// see a first name, the person's own coach the full name. A full name reaches
// the coach's other clients only after its person said yes (full-name-choice.ts).
// A challenge's leaderboard names people by the same rule (community-challenges.
// service.ts getLeaderboard); a workout leaderboard shows the chosen name, or the
// first name and last initial (src/leaderboard/board-name.ts).
// Voice notes exist in spaces only (VOICE_DM_NOT_SUPPORTED); the coach who runs a
// space hears them there, with no report needed.
export const COMMUNITY_VISIBILITY_TEXT =
  'Members of the community spaces you join can see your name and the posts, comments, reactions, shared wins, photos, voice notes and group messages you choose to share in those spaces. Other members see your first name; your coach sees your full name. If you choose to show your full name, your coach’s other clients see it in spaces open to all of them, in your coach’s main community feed and next to your shared wins. On the workout leaderboard, other people see the name you chose for it, or your first name and last initial if you chose none. On a challenge’s leaderboard, they see your name the way it stands next to your posts. Messages sent directly to your coach are not group messages. Members of a space, and the coach who runs it, can also hear the voice notes you leave there. A direct message can be read by you and the person you send it to. In a public space, anyone with its link can also read the coach’s posts there, exactly as the coach wrote them, including any names in them.';
// What a client can do is only what the mobile app offers today (SafetyMenu onDelete, a
// two-way block); it has no way to delete one comment or one direct message, no name editing
// and no way to leave such a space. An author's delete hides a post, a group message and a
// photo's caption (softDelete, softDeleteImage) and keeps the words until the account deletion
// (account-deletion.manifest.ts); it erases the photo and recording files and the shared win.
// A message deleted in the coaching chat loses its words at once (message-actions.service.ts), but a
// copy can stay: the coach's daily brief (CoachBrief), and AI drafts (AiActionDraft, AIDraft).
export const COMMUNITY_DELETE_TEXT =
  'You can delete your own posts, group messages, photos, voice notes and shared wins, and you can block another member, so that you no longer see each other’s posts, comments, messages or voice notes. When you delete a post, a group message or a photo, everyone in the app stops seeing it, and we keep its words (for a photo, the caption) until you ask us to delete them or your account is deleted. The pictures, voice recordings and shared wins you delete are erased. A message you delete in a coaching chat is removed for both of you, with its photos, and a copy of its words can stay in our records until you ask us to delete it or your account is deleted.';
// The review queue (community-moderation.service.ts listFlagged): the coach and the TGP team;
// in a public space also the coach and team who run it (listForRuleDReader).
export const COMMUNITY_REPORT_TEXT =
  'If someone reports a message or a voice note, your coach and the TGP team can read or hear it. In a public space, so can the coach and team who run it.';
export const LEADERBOARD_VISIBILITY_TEXT =
  'If you opt in to a leaderboard, the coach who runs it and the other people in that coach’s community who can open it can see your name, rank and participation information, such as workout counts, what you log in a challenge (for example sessions, steps or early nights), or a habit-consistency score and its change. The habit score uses check-in, workout, meal-log and coach-message activity, not the content of your private messages. You can opt out to hide your leaderboard entry.';

// Apple Guideline 1.2: word for word the sentence the in-app Community terms
// sheet shows before first Community use (mobile CommunityTermsGate).
export const COMMUNITY_ZERO_TOLERANCE_TEXT =
  'There is no tolerance for objectionable content or abusive users. Content that breaks these guidelines is removed, and the account that posted it can be removed.';

// Public paths of the two privacy documents. The mobile app links to the
// same paths (growth-project-mobile src/config/env.ts), so keep them stable.
export const PRIVACY_POLICY_PATH = '/privacy';
export const CONSUMER_HEALTH_POLICY_PATH = '/consumer-health-privacy';

// What Roman is and what he answers in a crisis. Linked from the privacy page ("Roman and AI")
// and from /help/support; not in the header nav.
export const ROMAN_SAFETY_LINK: Readonly<{ label: string; href: string }> = {
  label: 'Roman and your safety',
  href: '/roman-safety',
};

// Public account-deletion page (Google Play: a web URL where anyone can ask
// for account and data deletion without installing the app). Linked from the
// Privacy Policy, the /help nav and the shared policy footer.
export const DELETE_ACCOUNT_HELP_PATH = '/help/delete-account';

// O-611-6 (owner 2026-10-03): de-identified data under RCW 19.373.010
// (reasonable measures, public commitment not to re-identify, recipients
// bound to the same). RCW 19.373.010 asks for a commitment to *process* the
// data only in de-identified form, so the text says "keep and use" (Opus
// C-611-15). Published on /privacy, /consumer-health-privacy and the
// "What we keep" list of /help/delete-account.
export const DEIDENTIFIED_TEXT =
  'After an account is deleted, de-identified, aggregated information that cannot identify the person may be kept. TGP takes reasonable measures so it cannot be linked to anyone, and commits publicly to keep and use it only in de-identified form and never to try to re-identify it. If TGP ever shares it, TGP first requires by contract that whoever receives it does the same.';

// O-611-2 (owner 2026-10-03): no zero-retention agreement with Anthropic.
// Published on /privacy (retention list), the consumer health "Deletion"
// section and the "What we keep" list of /help/delete-account.
export const ANTHROPIC_RETENTION_TEXT =
  'Anthropic deletes what it receives within 30 days, except where its usage policy or the law requires it to keep it longer.';

// What the deletion run keeps (backend #608): the tombstone User row and the
// sign-in receipt (src/account-deletion/deletion-receipt.ts,
// DELETION_RECEIPT_DAYS = 30). Shared by the owner-approved /privacy
// deletion paragraph and the /help/delete-account "What we keep" list so the
// two cannot drift (Opus B-611-10). Neither phrase uses first person.
export const CLOSED_ACCOUNT_RECORD_TEXT =
  'a closed-account record with no name, contact details or profile, holding only an internal account number, the account type and dates such as when the account was opened and closed';
export const ONE_WAY_CODE_TEXT =
  'a one-way code made from it, for 30 days, so the app can tell you the account was deleted if you sign in again; then the code is discarded';

// Sign in with Apple (operator 116 ruling on Opus RG-1, 2026-10-03): #608
// revokes the Apple token only when APPLE_TEAM_ID, APPLE_SIGNIN_KEY_ID and
// APPLE_SIGNIN_PRIVATE_KEY are set, and production does not have them yet
// (apple-token-revocation.service.ts returns not_configured). The policy
// states only what is true today: the deletion run removes the Supabase
// sign-in identity, which is the app's link to the Apple Account, and the
// person can remove the app from their Apple Account themselves. A follow-up
// restores the revocation sentence once the owner sets the key.
// The steps are Apple's (B-611-17 / B-611-12): Apple Support 102571
// (published 2026-09-14) gives iPhone Settings > [your name] > Sign in with
// Apple > app > Delete > confirm; Sign-In & Security is the account.apple.com
// web path only. Used word for word by /privacy and /help/delete-account.
// C-611-18 (agent 117): that iPhone path is the iOS 18 and later one (iPhone
// User Guide 18.0 and 26). The app supports iOS 16.4 and later, and iOS 16
// and 17 use a different menu under Settings > [your name] > Password and
// Security (iPhone User Guide 16.0 and 17.0), so the iPhone sentence says
// iOS 18 or later and earlier versions get the web steps, which do not
// depend on the iOS version.
export const APPLE_SIGN_IN_SUPPORT_URL = 'https://support.apple.com/en-us/102571';
export const APPLE_SIGN_IN_SUPPORT_LINK: Readonly<{ label: string; href: string }> = {
  label: 'Apple Support: Manage your apps with Sign in with Apple',
  href: APPLE_SIGN_IN_SUPPORT_URL,
};
export const SIGN_IN_WITH_APPLE_DELETION_TEXT =
  'If you used Sign in with Apple, deleting your account ends the app’s link to your Apple Account. ' +
  'To remove the app from your Apple Account as well, on an iPhone with iOS 18 or later open Settings, tap your name, then Sign in with Apple, choose the app, tap Delete and follow the steps on screen to confirm. ' +
  'On an earlier version of iOS, or on any other device, sign in at account.apple.com, go to Sign-In & Security, select Sign in with Apple, choose the app and stop using Sign in with Apple for it.';

export type TrustPage =
  | 'privacy'
  | 'consumer-health'
  | 'terms'
  | 'security'
  | 'status'
  | 'roman-safety';

// Order and labels of the header nav. Every trust page links to every other
// one, and the consumer health policy is always one click away (RCW
// 19.373.020 requires a prominent link).
const TRUST_NAV: ReadonlyArray<{ page: TrustPage; href: string; label: string }> = [
  { page: 'privacy', href: PRIVACY_POLICY_PATH, label: 'Privacy' },
  {
    page: 'consumer-health',
    href: CONSUMER_HEALTH_POLICY_PATH,
    label: 'Consumer Health Privacy',
  },
  { page: 'terms', href: '/terms', label: 'Terms' },
  { page: 'security', href: '/security', label: 'Security' },
  { page: 'status', href: '/status', label: 'Status' },
];

interface RenderedLink {
  label: string;
  // Site-relative path ("/privacy") or mailto:/https: URL. Anything else is
  // rendered as "#" by safeHref().
  href: string;
}

interface RenderedSection {
  heading: string;
  // Each paragraph is plain text; headings/paragraphs are escaped at render.
  paragraphs: string[];
  // Optional bulleted list rendered after the paragraphs.
  bullets?: string[];
  // Optional paragraphs rendered after the bullets.
  closing?: string[];
  // Optional links rendered last.
  links?: RenderedLink[];
}

interface TrustPageContent {
  title: string;
  headline: string;
  intro: string;
  sections: RenderedSection[];
  // Footer line shown above the company line.
  footnote?: string;
}

// ---------------------------------------------------------------------------
// Privacy Policy (/privacy)
//
// Accuracy rules for this copy (see README "Trust pages"):
//  - Describe only behaviour that ships in the app and backend. Features that
//    stay behind a default-off flag are described with "if enabled".
//  - Name every vendor that receives personal data, and only vendors that the
//    code actually calls.
//  - Never mention the referral partner (owner C-6).
// ---------------------------------------------------------------------------
function privacyContent(): TrustPageContent {
  return {
    title: 'Privacy Policy — The Growth Project',
    headline: 'Privacy Policy',
    intro:
      'The Growth Project (“TGP”, “we”, “us”) provides personal-training ' +
      'software used by independent coaches and the people they coach, ' +
      'including Roman, an AI assistant inside the app. This policy explains ' +
      'what personal data we collect, where it comes from, why we use it, who ' +
      'receives it, how long we keep it and the choices you have. It describes ' +
      'the app as it works today; features that are switched on only for some ' +
      'accounts are marked “if enabled”.',
    sections: [
      {
        heading: 'Personal training only',
        paragraphs: [
          'TGP is a personal-training service. It is not a medical service, it does not diagnose or treat any condition, and nothing in the app, from Roman or from your coach is medical advice. We collect health and fitness information only to deliver personal training that you ask for.',
        ],
      },
      {
        heading: 'Consumer health data',
        paragraphs: [
          'Much of what you share with TGP is health information, for example your consultation answers, body measurements, food logs, sleep and heart-rate data. Our Consumer Health Data Privacy Policy describes that data, who receives it and how to exercise your rights over it, including the rights of Washington residents under the My Health My Data Act (RCW 19.373).',
        ],
        links: [
          {
            label: 'Read the Consumer Health Data Privacy Policy',
            href: CONSUMER_HEALTH_POLICY_PATH,
          },
        ],
      },
      {
        heading: 'What we collect',
        paragraphs: ['Depending on how you use TGP, we collect:'],
        bullets: [
          'Account and contact details — your name, email address (an Apple private relay address if you choose Hide My Email with Sign in with Apple), phone number (optional, except when you buy on the web), account role (client or coach), the invite code you used and the coach you are connected to. Passwords are handled by our authentication provider and are never stored in plain text.',
          'Identifiers — your TGP account ID, sign-in identifiers from Supabase, Apple or Google, and your device’s push-notification token.',
          'Consultation answers — your goal and why it matters, the sex used for nutrition formulas, date of birth, height, weight and goal weight, activity level, sleep, training experience and preferences, injuries, session length, training days and time, where you train and your equipment, how you eat, foods you avoid, meals per day, tracking history and what gets in the way, and your answers to the readiness questions (heart condition, chest pain, dizziness, bone or joint problems, medication, pregnancy or another reason) with any notes you add. We also store what we work out from them: your calorie and macro targets and the training plan you are assigned. Earlier versions of your answers are kept while your account exists.',
          'Coaching logs — meals and foods you log, macros, water, fasting, workouts (exercises, sets, reps, load and duration), check-ins (mood, energy, sleep and notes), habits, weight and progress entries. From these, from when your coach last wrote to you and from how you use the app we also work out a score that helps your coach see who may need a check-in.',
          'Meal photos — a photo you choose to keep with a food entry. You and your coach can see it. No AI looks at it.',
          'Photos in your coaching chat — the photos you and your coach send each other. You, your coach and any coach on their team who is assigned to you can see them. No AI looks at them.',
          'Apple Health or Health Connect data, only if you connect it — steps, active energy, heart rate, resting heart rate, heart-rate variability, VO2 max, workouts and distance, weight, body fat, blood pressure, sleep, blood-oxygen saturation, respiratory rate and body temperature, with the source, time and time zone of each reading. Apple Health is on iPhone; Health Connect is on Android. The app reads this data with your permission and sends it to our servers so you and your coach can see it; it does not write data back to Apple Health or Health Connect.',
          'Messages and community content — messages with your coach; posts, comments and reactions in the community spaces your coach runs, your space memberships and when you joined them; direct messages and voice notes; and reports and blocks you make.',
          'Community photos — the photos you post in a community space, and their captions.',
          'Roman conversations — what you write to Roman and Roman’s replies.',
          'Roman’s notes and summaries — short notes Roman keeps about your training, preferences and circumstances, from your Roman chats and from everything you log or connect in the app, as part of the Roman permission (see “Roman and AI” below).',
          // The nightly score: src/coach/coach-effectiveness.service.ts (three parts).
          // The setup answers: src/coach/consultation. Name and business name stand on the
          // invite page (src/invite-landing), name, photo and bio on the package's web page
          // (src/storefront/pay-page.html.ts), headline and specialties on the card behind an
          // invite code (src/invite-codes, previewCode).
          'If you coach — your answers to the coach setup questions, such as your business name, bio and specialties (anyone with your invite link or a link to one of your packages can see your name, photo, business name, headline, bio and specialties); the email addresses of people you invite, so we can send the invitation and check that the right person uses it; and the videos and PDF files you upload for your clients. We also work out a score each night from how your clients stay, finish their first 90 days and message with you. The app does not show it; the TGP team can see it, and you can ask us for yours.',
          'Payments — card details are entered into Stripe’s checkout and are collected by Stripe. We receive and store payment status, amounts, currency, the package or subscription purchased, refunds, invoices, billing email, and your card brand, last four digits and expiry month. For coaches we also store Stripe payout status and amounts, the bank name and last four digits of the payout account, and AI-credit balances and spending. We never receive or store full card or bank account numbers.',
          'Support — emails you send us.',
          'Device, usage and diagnostic data — IP address, browser or device type, app version, request times and security logs; product analytics events and screen views linked to your account ID, with an approximate location (country, region, city, postal area, time zone and the rough coordinates of that area) that PostHog, the analytics provider, works out from the IP address of the device that sends them; and crash and performance reports linked to your account ID, with no name or email address attached. The analytics events include when you open or start a checkout and, for coaches, invoice amounts.',
          'Food searches — the words you search for when logging food.',
        ],
      },
      {
        heading: 'Where it comes from',
        bullets: [
          'You, when you sign up, complete the consultation, log, message, post or contact support.',
          'Your phone’s Apple Health or Health Connect store, only after you grant permission in the app.',
          'Your coach, who sets your plan and targets and writes to you.',
          'Our own systems and Roman, which calculate targets, generate plans and replies, and record how the app is used.',
          'Apple or Google, when you sign in with them, and Stripe, which tells us whether a payment succeeded.',
          'Other members, when they reply to you or mention you in a community space.',
        ],
        paragraphs: [],
      },
      {
        heading: 'How we use it',
        bullets: [
          'To run your personal training: build your plan and targets, show your progress, and let you and your coach work together.',
          'To power Roman and your coach’s AI drafts about you, after you agree (see “Roman and AI” below).',
          'If you coach on TGP and the feature is on: to let Roman learn your coaching methods, so he answers your clients the way you coach (see “Roman and AI” below).',
          'To send the messages you expect: account emails, reminders and push notifications.',
          'TGP Fitness sends you plan renewal offers only if you said yes to them, and you can turn them off in Settings.',
          'To provide support, keep the service safe and secure, prevent abuse, moderate the community and fix problems.',
          'To understand, in aggregate, which parts of the app work and which do not.',
          'To process payments and coach payouts, and to meet legal, tax and accounting duties.',
        ],
        paragraphs: [],
        closing: [
          'We do not sell personal data. We do not use health data for advertising or marketing, we do not show third-party ads, and we do not track you across other companies’ apps or websites. We do not use your data to train AI models.',
          'Health and fitness data is never used for advertising or for data mining other than to improve health management, and is used for health research only with your permission.',
        ],
      },
      {
        heading: 'Who can see your data',
        bullets: [
          'You.',
          'Your coach, and any coach on their team who is assigned to you: your profile, consultation answers including readiness answers, targets and plan, logs, check-ins, connected health data and your messages with them. If any readiness answer is yes, your coach is told so they can adjust your training.',
          // B-PRIVACY-1 (after the leaderboard opt-in fix, b#747): community
          // spaces and the opt-in leaderboard. Same text on the health policy.
          `${COMMUNITY_VISIBILITY_TEXT} Coaches can sort the members of their spaces by when they joined.`,
          COMMUNITY_DELETE_TEXT,
          COMMUNITY_REPORT_TEXT,
          LEADERBOARD_VISIBILITY_TEXT,
          'Roman conversations are not visible to your coach, assistant coaches or any coach-facing screen. They are stored securely; TGP staff can access them only for support, safety and debugging.',
          // src/landing-pages (CoachLandingLead), and crm: the coach's own HubSpot, Mailchimp or similar.
          'We keep the details you leave on a coach’s web page. They go to that coach, and to a customer tool the coach has connected, such as HubSpot or Mailchimp.',
          'TGP staff, only when needed to provide support, keep people safe, fix problems, secure the service or meet a legal duty.',
          'The service providers listed below, only to run the service for us.',
        ],
        paragraphs: [],
        closing: [
          'Whoever referred you to The Growth Project does not see your account or your data, unless that person is also your coach.',
        ],
      },
      {
        heading: 'Roman and AI',
        paragraphs: [
          'Roman is an AI assistant powered by Anthropic. At the start of the consultation the app asks you to tick a box, which you need to do to continue: it covers the personal-training waiver and lets TGP and your coach collect and use your information to coach you. Letting Roman and your coach’s AI drafts use your information is a separate, optional choice that names Anthropic as the AI provider and lists the data it receives: the app asks for it when you first open Roman or, in some versions of the app, in a second box on the same screen. If you do not allow it, nothing about you is sent to Anthropic, and your plan, your coach, the community and Roman’s guided tour work as usual.',
          'When you use Roman, we send Anthropic your message, the earlier turns of that conversation, and context drawn from your own account: your profile, consultation and readiness answers, food, water and habit logs, workouts and workout history, check-ins, bookings, wearable, health and sleep data, messages with your coach and the community posts you write. When your coach asks for an AI draft about you, the same kinds of data are sent. Roman may also read, and send to Anthropic, your fasting logs, your earlier Roman conversations that you have not deleted and daily summaries of your connected health data, including sleep stages, bedtime and wake time, body weight and body fat, and blood pressure. Roman never reads the raw heart-rate readings your device records. With Roman’s memory off, only your own data is used — never another client’s, and never your coach’s private notes about you. ' +
            WEARABLE_AI_NOTES_TEXT,
          'Roman’s memory is part of the Roman permission the app asks for when you first open Roman or, in some versions of the app, in a second box at the start of the consultation, and it is on unless you turn it off. Roman keeps notes and summaries about your training, preferences and circumstances, from your Roman chats and from everything you log or connect in the app, to personalise his replies. Roman may also learn your coach’s methods, including from your coach’s private session notes, and information about your training may help with that without identifying you. Roman never quotes those notes or shows you another client’s information. Your coach never sees your conversations with Roman or his notes about you. You can turn Roman’s memory off at any time in Settings > Privacy > Roman and AI; Roman then stops using his notes until you turn it back on. Turning memory off, withdrawing the AI agreement or deleting a chat does not delete the notes: they are kept with your account and deleted when you delete your account.',
          'Roman conversations are kept until you delete them or your account. You can delete a conversation at any time in the app, which removes its messages from our database straight away. Deleting a chat removes its messages but not Roman’s notes; deleting your account removes them. You can allow or withdraw the optional AI agreement at any time in Settings > Privacy > Roman and AI; when you withdraw it, Roman and AI drafts about you stop until you agree again.',
          'If you coach on TGP and the feature is on, Roman also learns your coaching methods, so that he answers your clients the way you coach. Anthropic processes your coaching team’s general guidelines and meal plans, program templates and library workouts, and the exercises you program most. For clients who keep Roman’s memory on, it also processes your messages to them, your private session notes about them, the guidelines and meal plans written for them, and figures worked out across at least three of those clients, such as sessions per week, macro targets and how you handle Roman’s suggested plan changes. Your clients’ and team members’ names, and any email addresses, phone numbers, links and dates, are removed first. From this, Anthropic writes a summary of your methods that Roman uses only when he replies to your clients who keep his memory on. The summary itself is not shown in the app, to you or to your clients, and Roman never quotes your session notes or messages. It is kept with the head coach’s account (yours, if you coach on your own), included in that coach’s data export and deleted with that account. When the feature is off, no new summary is built and Roman does not use it.',
          'If we turn it on, coaches can also use AI inbox sorting in the community. Anthropic sorts the community posts and messages a coach has not yet answered into five groups (urgent, a win to celebrate, a form check, general, no action needed) and writes a short summary of each for the coach. Sorting only includes posts and messages from members who allowed Roman and AI to use their information; everything else stays in the coach’s regular inbox, unsorted. For each item it receives up to 240 characters of the text, the name of the member who wrote it, the cohort name and how many hours ago it was posted. It only sorts and summarises: it never replies, posts or acts on anything, and only the coach sees the result. Perplexity, if enabled, is used to write short generic encouragement after your first logged milestones (it receives only the type of milestone, not your data).',
          'Roman gives general fitness and nutrition guidance, not medical advice. If something sounds like an emergency, Roman points you to 911; if you are in crisis, to 988.',
        ],
        links: [ROMAN_SAFETY_LINK],
      },
      {
        heading: 'Service providers',
        paragraphs: [
          'We use these providers to run the service. Each receives only what it needs for its job. We do not sell data to them, and we do not give them your data for advertising.',
        ],
        bullets: [
          'Supabase — sign-in, database and file storage (for example voice notes).',
          'Fly.io — hosting for our servers.',
          // Owner 2026-12-22. test/privacy-short-term-store.spec.ts runs every writer and holds each word.
          'Upstash — a short-term store that limits repeated requests, keeps recent food searches and checks the code we email during a web purchase. It receives IP addresses, TGP account IDs, email addresses in a scrambled form, searched words with no name attached, and payment references. Entries expire within 25 hours of their last use.',
          'Stripe — card payments, invoices and coach payouts.',
          'Anthropic — Roman and coach AI drafts, after you agree; sorting and summarising a coach’s unanswered community posts and messages for that coach, if turned on, only for members who agreed; learning a coach’s methods from that coach’s content, if turned on (see “Roman and AI”).',
          'OpenAI — an automatic safety check of photos posted in Community, before they appear. It receives the photo and its caption, with no name or account details.',
          'Perplexity — generic milestone messages, if enabled.',
          'PostHog — product analytics. Session recording is off.',
          'Sentry — crash and performance monitoring.',
          'Resend — account and notification emails.',
          'Mux — hosting and playback of the videos coaches upload. It receives the video files, with no name, email or account details attached. When a video is uploaded or played, the device connects to Mux directly, so Mux also receives its IP address and device type.',
          'Expo, with Apple and Google push services — delivery of push notifications.',
          'Apple and Google — Sign in with Apple and Google sign-in, if you choose them.',
          'Apple Health (iPhone) and Health Connect (Android) — the on-device health stores you can choose to connect. We read from them; we do not send your TGP data to them.',
          'USDA FoodData Central and Open Food Facts — food search. Our servers send them only the words you search for and the code of a food you pick, never your name, account or health data. Search results are cached for 24 hours.',
        ],
        closing: [COMMUNITY_SAFETY_ALERT_TEXT],
      },
      {
        heading: 'Pictures your phone loads from other companies',
        paragraphs: [PICTURE_HOSTS_TEXT],
      },
      {
        heading: 'Legal reasons',
        paragraphs: [
          'We may disclose information when the law requires it, to protect someone’s safety, or to protect TGP and its users from fraud or abuse. If TGP is reorganised or sold, personal data would move only under this policy, and we would tell you first.',
        ],
      },
      {
        heading: 'How long we keep it',
        bullets: [
          'Account, consultation, coaching, health and community data — while your account is open, until you delete it or ask us to delete it. “Who can see your data” says what we keep of a post, message or photo you delete.',
          'Roman conversations — kept until you delete them or your account.',
          'Roman’s notes and summaries — kept with your account until you delete it, including while Roman’s memory is off; deleting a chat does not remove them.',
          'Roman’s summary of a coach’s methods — kept with the head coach’s account until that account is deleted.',
          'Food search results — 24 hours in our cache.',
          'Payment, invoice and tax records — as long as the law requires.',
          // guest-checkout.service.ts PII_RETENTION_MS, guest-checkout-pii-scrub.service.ts. Stripe:
          // the billing details of every Pay (pay-page.html.ts) and the customer of a plan or trial.
          'Details from a web purchase you did not finish — up to 13 months in our records. If you pressed Pay, Stripe keeps its own copy, which you can ask us to delete.',
          'Security and audit logs — as long as needed to protect the service and meet legal duties.',
          'Backups — database backups and copies are never kept more than six months after a confirmed deletion request. Copies of the database made before an update to the service are deleted 30 days after the update is verified, and never kept beyond 90 days.',
          'Error reports in Sentry — 90 days.',
          'Email logs in Resend — 30 days.',
          'Product analytics in PostHog — a deleted person is removed from PostHog within 30 days of the deletion.',
          `What Anthropic receives — ${ANTHROPIC_RETENTION_TEXT}`,
        ],
        paragraphs: [],
      },
      {
        heading: 'Deleting your account',
        paragraphs: [
          'Unless a shorter period is listed above, your information is kept while your account is open. Deletion can be started in the app or by email.',
          // Owner-approved paragraph (O-611-1). Only the Sign in with Apple
          // sentence changed in FIX ROUND 8 (operator ruling on RG-1), and Google
          // is named since DECISION 7947699973 point 8; the
          // shared constants render the approved words byte for byte.
          'You can delete your account in the app: Settings, then Delete account (coaches: Delete my account). You confirm with your password, Sign in with Apple or Google, and deletion is scheduled straight away with a 14-day grace period during which you can cancel. After that, your profile, consultation answers, logs, meal photos, connected health data, Roman conversations, notifications and community memberships are permanently deleted, and the content of your community posts, photos and messages is removed. ' +
            `${SIGN_IN_WITH_APPLE_DELETION_TEXT} ` +
            'We keep only what we must: the payment records the law requires; security and audit logs; one deletion record with a random reference, the date and the result; and ' +
            `${CLOSED_ACCOUNT_RECORD_TEXT}, so the records we must keep still point to one closed account. ` +
            'While removing your sign-in account at your sign-in provider is still being retried, we also keep that provider’s account ID. ' +
            'While asking our service providers to delete their copies is still being retried, we also keep the email address and Stripe customer reference they need. ' +
            `Once it is removed, we keep only ${ONE_WAY_CODE_TEXT}.`,
          // OPERATOR RULING (agent 160, from #1105 LEARN-FROZEN-MEDIA; #1096
          // kept lessons): what a coach's deletion leaves with their clients.
          'If you coach, deleting your account does not delete your clients: they keep their own data, the plans you assigned them, and the lessons they completed or that are in a course they are enrolled in, including the video or file each of those lessons plays. Only a client who keeps a lesson can open its video or file.',
          `You can also ask us to delete your account, or only some of your health data, by emailing ${SUPPORT_EMAIL}. We tell our service providers about deletion requests so they delete their copies too. At Stripe, we delete your customer record and saved cards; Stripe keeps the payment records the law requires.`,
        ],
        links: [
          {
            label: 'How to delete your account, with or without the app',
            href: DELETE_ACCOUNT_HELP_PATH,
          },
          APPLE_SIGN_IN_SUPPORT_LINK,
        ],
      },
      {
        heading: 'De-identified information',
        paragraphs: [DEIDENTIFIED_TEXT],
      },
      {
        heading: 'Your rights and choices',
        bullets: [
          `See and download your data — in the app (Trust & Privacy, then Request data export) or by email. ${DOWNLOAD_LEAVES_OUT_TEXT}`,
          'Correct your data — in the app, or by email.',
          'Delete your account or specific data — as described above.',
          'Withdraw your AI agreement — Roman and AI drafts about you stop.',
          'Disconnect Apple Health or Health Connect — at any time in the app or in your phone’s settings; we stop receiving new readings.',
          'Turn off push notifications — in your phone’s settings.',
        ],
        paragraphs: [],
        closing: [
          `To exercise any right, email ${SUPPORT_EMAIL} from the address on your account. No account? If a coach invited you, you left details on a coach’s web page, or you started a purchase on the web, email us from that address. We may ask you to confirm your identity, we never require you to create a new account, and we respond within 30 days. Where privacy laws give you more rights (for example in Washington, California, the UK or the EEA), we honour them. If we decline a request you can appeal, as described in the Consumer Health Data Privacy Policy.`,
        ],
      },
      {
        heading: 'Children',
        paragraphs: [
          'You must be 16 or older to use TGP. The service is not directed to children under 16 and we do not knowingly collect their data. If you believe a child under 16 has an account, email us and we will delete it.',
        ],
      },
      {
        heading: 'Security',
        paragraphs: [
          'We protect data with encryption in transit and at rest, access controls and monitoring. No system is perfectly secure; our Security page describes what we do today.',
        ],
        links: [{ label: 'Security', href: '/security' }],
      },
      {
        heading: 'Changes',
        paragraphs: [
          'When we change this policy we update the date at the top and, for material changes, tell you in the app or by email first. We will not collect new categories of health data, or use it for new purposes, without telling you and asking for your agreement first.',
        ],
      },
      {
        heading: 'Contact',
        paragraphs: [
          `For privacy questions or requests, email ${SUPPORT_EMAIL}. ${SUPPORT_ANSWER_TEXT}`,
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Consumer Health Data Privacy Policy (/consumer-health-privacy)
//
// Written to the disclosure list in RCW 19.373.020 and the consumer rights in
// RCW 19.373.040 (Washington My Health My Data Act). Same accuracy rules as
// the privacy policy above.
// ---------------------------------------------------------------------------
function consumerHealthContent(): TrustPageContent {
  return {
    title: 'Consumer Health Data Privacy Policy — The Growth Project',
    headline: 'Consumer Health Data Privacy Policy',
    intro:
      'This policy explains how The Growth Project (“TGP”, “we”, “us”) ' +
      'collects, uses and shares consumer health data, and how you can ' +
      'exercise your rights over it. It is written for the Washington My ' +
      'Health My Data Act (RCW 19.373) and applies to everyone who uses TGP. ' +
      'It adds to our Privacy Policy, which covers all personal data. TGP is ' +
      'a personal-training service: it does not diagnose or treat any ' +
      'condition.',
    sections: [
      {
        heading: 'What counts as consumer health data',
        paragraphs: [
          'Consumer health data is personal information that is linked or reasonably linkable to you and identifies your past, present or future physical or mental health. In TGP that includes body measurements, readiness and injury answers, food and fitness logs, meal photos, sleep and heart-rate readings, and anything about your health that you choose to write, say or show in a message, post, photo, voice note or Roman conversation. It also includes conclusions drawn from that data, such as your calorie and macro targets.',
        ],
      },
      {
        heading: 'Categories we collect and why',
        bullets: [
          'Body and profile measurements — sex used for nutrition formulas, date of birth, height, weight, goal weight, body fat. Used to calculate your targets, choose a suitable plan and show progress.',
          'Readiness and safety answers — heart condition, chest pain, dizziness, bone or joint problems, medication, pregnancy or another reason to take care, injuries, and any notes you add. Used to adapt your training safely and, if any answer is yes, to tell your coach.',
          'Lifestyle and nutrition — activity level, sleep, way of eating, foods you avoid, meals per day, food, macro, water and fasting logs, and meal photos: a photo you choose to keep with a food entry. No AI looks at it. Used to coach your nutrition and habits.',
          'Fitness and training — training experience, workouts, sets, reps, load, duration, distance and workout history. Used to build and adjust your plan.',
          'Check-ins — mood, energy, sleep and notes. Used to follow how you are doing between sessions.',
          'Connected health data, only if you connect Apple Health or Health Connect — steps, active energy, heart rate, resting heart rate, heart-rate variability, VO2 max, workouts, distance, weight, body fat, blood pressure, sleep, blood-oxygen saturation, respiratory rate and body temperature. Used to show your activity, recovery and sleep to you and your coach and to personalise coaching.',
          'Health information in your words — anything health-related you write to your coach, in a community space or to Roman, put in a direct message or voice note, or show in a photo you post in Community. Used to deliver the conversation you started.',
          'Roman’s notes and summaries — short notes Roman keeps about your training, preferences and circumstances, from your Roman chats and from everything you log or connect, as part of the Roman permission the app asks for when you first open Roman or, in some versions of the app, in a second box at the start of the consultation. Used to personalise Roman’s replies. Roman’s memory is on unless you turn it off in Settings > Privacy > Roman and AI; while it is off, Roman does not use the notes. Turning memory off or deleting a chat does not remove them; they are kept with your account and deleted when you delete your account.',
          'Derived information — calorie and macro targets, the plan assigned to you, trends in your readings, Roman’s replies, and Roman’s notes and summaries. It also includes a score that helps your coach see who may need a check-in. Used to coach you.',
        ],
        paragraphs: [],
        closing: [
          'We use consumer health data only to provide the personal training you ask for, to provide Roman and your coach’s AI drafts after you agree, to help Roman learn your coach’s methods without identifying you if you keep Roman’s memory on and the feature is on, to keep the service safe and secure, and to meet legal duties. We do not use it for advertising or marketing, we do not sell it, and we do not use it to train AI models.',
          'Health and fitness data is never used for advertising or for data mining other than to improve health management, and is used for health research only with your permission.',
        ],
      },
      {
        heading: 'Where it comes from',
        bullets: [
          'You — your consultation answers, logs, check-ins, messages, posts, photos, voice notes and Roman conversations.',
          'Your phone’s Apple Health or Health Connect store, after you grant permission in the app.',
          'Your coach — the plan, targets and messages they create for you.',
          'Our systems and Roman — the targets, plans, trends, score and replies we calculate or generate from your data.',
        ],
        paragraphs: [],
      },
      {
        heading: 'Categories we share',
        paragraphs: ['We share the health data described above only as follows:'],
        bullets: [
          'Your coach, and any coach on their team assigned to you — your consultation and readiness answers, targets and plan, logs, meal photos, check-ins, connected health data and your messages with them. Your Roman conversations are never shared with your coach.',
          COMMUNITY_VISIBILITY_TEXT,
          COMMUNITY_DELETE_TEXT,
          COMMUNITY_REPORT_TEXT,
          LEADERBOARD_VISIBILITY_TEXT,
          'Service providers that process data on our behalf: Supabase (database, sign-in and file storage) and Fly.io (hosting) receive all categories; Anthropic receives the categories listed in your AI agreement to generate Roman’s replies, his short notes on your Health pages and your coach’s AI drafts and AI notes; if you keep Roman’s memory on and the feature is on, your coach’s messages to you, their private session notes about you, the guidelines and meal plans written for you and figures from your plan combined with those of at least two other clients, with names and contact details removed, so Roman can learn your coach’s methods; and, if turned on, up to 240 characters of each community post or message your coach has not yet answered, with your name, the cohort name and its age, so it can sort and summarise them for your coach (only if you allowed Roman and AI to use your information); Sentry (error monitoring) receives error reports, and the text of an error can hold a health detail; PostHog (product analytics) receives what you do in the app, for example that you logged a meal, finished a workout or reached a milestone, but not what you ate, your body measurements or what you wrote; Resend (email) and Expo (push notifications) receive the content of the emails and notifications we send you; Mux (video hosting and playback) receives the videos coaches upload.',
          // FR-1187 (LS-1187 B2): a caption can be health data ("Health information in your words" above).
          'OpenAI — an automatic safety check of photos posted in Community, before they appear. It receives the photo and its caption, with no name or account details.',
          COMMUNITY_SAFETY_ALERT_TEXT,
          'Food search providers (USDA FoodData Central and Open Food Facts) receive from our servers only the words you search for and the code of a food you pick, never your identity or health data.',
          PICTURE_HOSTS_TEXT,
          'Authorities, when the law requires it or to protect someone’s safety.',
        ],
        closing: [
          'After you allow Roman and AI to use your information, Roman may read, and send to Anthropic, your fasting logs, your earlier Roman conversations that you have not deleted, the community posts you wrote and daily summaries of your connected health data, including sleep stages, bedtime and wake time, body weight and body fat, and blood pressure. Roman never reads the raw heart-rate readings your device records.',
          WEARABLE_AI_NOTES_TEXT,
        ],
      },
      {
        heading: 'Who we do not share with',
        bullets: [
          'Whoever referred you to The Growth Project does not see your account or your data, unless that person is also your coach.',
          'No data brokers or advertisers. We do not sell consumer health data and we do not share it for advertising.',
          'No affiliates. TGP has no affiliates that receive consumer health data.',
        ],
        paragraphs: [],
      },
      {
        heading: 'Consent',
        paragraphs: [
          // D2 (owner-approved 2026-10-01 09:07 PDT); its first paragraph is the
          // STORE-E4C one-box line POL-5 (needs owner), true for the one-box and the
          // older two-box screens. Pinned by test/store-e4c-policy-lines.spec.ts.
          "Before we collect your consultation answers, the app asks you to tick a box, which you need to do to continue: it covers the personal-training waiver and lets TGP and your coach collect and use your information to coach you. Letting Roman and your coach's AI drafts use your information is a separate, optional choice that names Anthropic as the AI provider and lists the data it receives: the app asks for it when you first open Roman or, in some versions of the app, in a second box on the same screen. If you do not allow it, nothing about you is sent to Anthropic. Connecting Apple Health or Health Connect asks for separate permission on your phone. We will not collect new categories of health data, or use or share it for new purposes, without telling you first and asking for your agreement.",
          'You can withdraw the optional AI agreement at any time in Settings > Privacy; Roman and AI drafts about you then stop. To stop all collection, delete your account in Settings > Account. You can also disconnect Apple Health or Health Connect, and delete your data, as described below.',
        ],
      },
      {
        heading: 'Your rights',
        bullets: [
          'Confirm and access — ask whether we collect, share or sell your consumer health data, and get a copy of it.',
          'Recipient list — get a list of every third party and affiliate we have shared your consumer health data with, and an email address or online contact for each.',
          'Withdraw consent — stop our collection and sharing that relies on your agreement.',
          'Delete — have your consumer health data deleted, from our systems and from those of the providers we shared it with.',
          'Appeal — ask us to reconsider if we decline a request.',
        ],
        paragraphs: [],
        closing: ['We will not treat you differently for exercising these rights.'],
      },
      {
        heading: 'How to make a request',
        paragraphs: [
          `Email ${SUPPORT_EMAIL} with “Health data request” in the subject and say which right you want to use. You can also delete your account and data in the app (Settings, then Delete account) and download a copy in the app (Trust & Privacy, then Request data export). ${DOWNLOAD_LEAVES_OUT_TEXT}`,
          'To protect you, we verify requests: we will ask you to write from, or confirm access to, the email address on your account, or to sign in. You never need to create a new account to make a request. If we cannot verify a request with reasonable effort, we will ask for the minimum extra information we need.',
          'Requests are free up to twice a year. If requests are clearly unfounded, excessive or repetitive, we may charge a reasonable fee or decline, and we will explain why.',
          'We respond without undue delay and within 45 days of receiving your request. If we need more time because a request is complex, we may extend that once by up to 45 more days; if so, we will tell you why within the first 45 days.',
        ],
      },
      {
        heading: 'Deletion',
        paragraphs: [
          'When we delete your consumer health data we remove it from our live systems and tell every service provider we shared it with, so they delete their copies too. Database backups and copies are never kept more than six months after a confirmed deletion request; copies of the database made before an update to the service are deleted 30 days after the update is verified, and never kept beyond 90 days. ' +
            `${ANTHROPIC_RETENTION_TEXT} ` +
            'Deleting your account in the app starts a 14-day grace period you can cancel; after that, deletion is permanent.',
          DEIDENTIFIED_TEXT,
        ],
      },
      {
        heading: 'Appeals',
        paragraphs: [
          `If we decline your request, you can appeal by replying to our decision or by emailing ${SUPPORT_EMAIL} with “Health data appeal” in the subject. We will tell you in writing what we did or did not do, and why, within 45 days of receiving your appeal. If we deny your appeal, you can contact the Washington State Attorney General at https://www.atg.wa.gov/file-complaint.`,
        ],
      },
      {
        heading: 'How we protect it',
        paragraphs: [
          'Only people and providers who need consumer health data to provide the service, keep people safe or fix problems can access it. We encrypt data in transit and at rest and limit staff access. We do not use location to identify or track people near health-care services, and we do not collect precise location.',
        ],
      },
      {
        heading: 'Contact',
        paragraphs: [`Questions about this policy or your consumer health data: ${SUPPORT_EMAIL}.`],
        links: [{ label: 'Read the full Privacy Policy', href: PRIVACY_POLICY_PATH }],
      },
    ],
  };
}

function termsContent(): TrustPageContent {
  return {
    title: 'Terms of Service — The Growth Project',
    headline: 'Terms of Service',
    intro:
      'These terms describe the agreement between you and The Growth Project ' +
      '(“TGP”) when you use our software.',
    sections: [
      {
        heading: 'Eligibility and account',
        paragraphs: [
          'You must be 16 or older to use the service. You can sign up as a client or as a coach; signing up with a coach’s invite code makes you that coach’s client. You are responsible for the accuracy of the information you provide and for keeping your account credentials safe. You may not share your account with anyone else.',
        ],
      },
      {
        heading: 'Acceptable use',
        paragraphs: [
          'You agree not to misuse the service. In particular, you may not attempt to disrupt or break security controls, scrape or abuse the API, upload unlawful, harassing or harmful content, or impersonate another person. Community content can be reported and members can be blocked. We may remove content and suspend or terminate accounts that violate these rules.',
          COMMUNITY_ZERO_TOLERANCE_TEXT,
        ],
      },
      {
        heading: 'Personal training, not medical care',
        paragraphs: [
          'TGP is a personal-training service, not a medical or licensed health-care service. It does not diagnose or treat any condition. Information provided by the app, by Roman or other AI features, or by your coach within the app is general fitness and nutrition guidance and is not a substitute for professional medical, mental-health, legal or financial advice. Speak to a qualified professional before making decisions that affect your health. In an emergency call 911; in a mental-health crisis call or text 988.',
          'Before your consultation you are asked to accept the personal-training waiver, which you need to do to continue. Letting Roman and your coach’s AI drafts use your information, processed by Anthropic, is a separate, optional choice. Roman is an AI assistant powered by Anthropic; its replies can be wrong, so use your judgement and check with your coach.',
        ],
      },
      {
        heading: 'Privacy',
        paragraphs: [
          'Our Privacy Policy and Consumer Health Data Privacy Policy explain how we handle your data. They form part of these terms.',
        ],
        links: [
          { label: 'Privacy Policy', href: PRIVACY_POLICY_PATH },
          {
            label: 'Consumer Health Data Privacy Policy',
            href: CONSUMER_HEALTH_POLICY_PATH,
          },
        ],
      },
      {
        heading: 'Subscriptions and billing',
        paragraphs: [
          "Paid coaching packages and subscriptions are billed through Stripe on the schedule shown at checkout. You can cancel at any time; cancellation takes effect at the end of the current billing period. If a plan has a refund rule, it stands on the plan's page. All other refunds are handled on a case-by-case basis — email the address below.",
        ],
      },
      {
        heading: 'Intellectual property',
        paragraphs: [
          'The software, brand, and product design are owned by The Growth Project. Coaching content you create remains yours; you grant The Growth Project a limited licence to host, display and process it as required to operate the service, including, when the feature is on, processing by its AI provider, Anthropic, so that Roman can learn your coaching methods and answer your clients the way you coach (see the Privacy Policy).',
        ],
      },
      {
        // Licences and addresses as on world.openfoodfacts.org/terms-of-use (2026-12-22).
        heading: 'Food data',
        paragraphs: [
          'Some of the food data and product photos in the app come from Open Food Facts. The data is made available under the Open Database License (ODbL), its individual contents under the Database Contents License (DbCL), and the photos under a Creative Commons Attribution-ShareAlike licence (CC BY-SA).',
        ],
        links: [
          { label: 'Open Food Facts', href: 'https://world.openfoodfacts.org' },
          {
            label: 'Open Database License (ODbL) 1.0',
            href: 'https://opendatacommons.org/licenses/odbl/1.0/',
          },
          {
            label: 'Database Contents License (DbCL) 1.0',
            href: 'https://opendatacommons.org/licenses/dbcl/1.0/',
          },
          {
            label: 'CC BY-SA 3.0',
            href: 'https://creativecommons.org/licenses/by-sa/3.0/deed.en',
          },
        ],
      },
      {
        heading: 'Disclaimers and liability',
        paragraphs: [
          'The service is provided on an “as is” basis. To the maximum extent permitted by law, we disclaim implied warranties and our aggregate liability for any claim arising from the service is limited to the amount you paid us in the 12 months preceding the claim.',
        ],
      },
      {
        heading: 'Termination',
        paragraphs: [
          'You can stop using the service at any time and delete your account in the app (Settings, then Delete account; coaches: Delete my account) or by email. We can suspend or terminate accounts for violations of these terms or to protect the service and its users.',
        ],
      },
      {
        heading: 'Changes',
        paragraphs: [
          'We may update these terms as the product evolves. Material changes will be announced in the app or by email at least 14 days before they take effect.',
        ],
      },
      {
        heading: 'Contact',
        paragraphs: [`Questions about these terms can be sent to ${SUPPORT_EMAIL}.`],
      },
    ],
  };
}

function securityContent(): TrustPageContent {
  return {
    title: 'Security — The Growth Project',
    headline: 'Security',
    intro:
      'We take security seriously because our customers trust us with ' +
      'sensitive coaching data. This page describes the practical controls ' +
      'we have in place today and the channel for reporting issues.',
    sections: [
      {
        heading: 'Transport and storage',
        paragraphs: [
          'All traffic to the service is encrypted in transit using TLS 1.2 or higher (TLS 1.3 where the client supports it). Data at rest is encrypted by our managed database provider using AES-256.',
        ],
      },
      {
        heading: 'Authentication',
        paragraphs: [
          'User accounts are protected by Supabase-managed authentication. Passwords are never stored in plaintext. Sign-in tokens expire and are renewed, and sensitive endpoints enforce per-route rate limits.',
        ],
      },
      {
        heading: 'Access control',
        paragraphs: [
          'Production access is limited to the operator. Admin and platform-owner endpoints are gated behind explicit role checks and are tested.',
        ],
      },
      {
        heading: 'Logging and monitoring',
        paragraphs: [
          'We use Sentry for error monitoring and structured request logs for audit trail. Logs do not contain passwords or full card numbers. Server errors (5xx) are sent to Sentry; 4xx responses are deliberately not sent to error monitoring to avoid noise from validation failures.',
        ],
      },
      {
        heading: 'Vendor posture',
        paragraphs: [
          'We rely on a small number of well-known vendors (hosting, database, email, error monitoring, Stripe for billing). We choose providers that publish their own security posture; we do not, however, currently hold an independent audit certification (for example SOC 2 or ISO 27001). When that changes we will say so on this page.',
        ],
      },
      {
        heading: 'Incident response',
        paragraphs: [
          `If we discover an incident that meaningfully affects customer data, we will tell the people affected as soon as we can, and always within the time the law sets. To report a suspected vulnerability or active incident, email ${SUPPORT_EMAIL} with “SECURITY” in the subject line. ${SUPPORT_ANSWER_TEXT}`,
        ],
      },
      {
        heading: 'Responsible disclosure',
        paragraphs: [
          'We welcome reports from independent security researchers. Please give us a reasonable window to fix issues before public disclosure. We do not currently run a paid bug-bounty programme, but we are happy to credit reporters who help us stay safe.',
        ],
      },
    ],
    footnote:
      'We list certifications only when we hold them. The absence of a certification on this page means we have not obtained it.',
  };
}

function statusContent(): TrustPageContent {
  return {
    title: 'Status — The Growth Project',
    headline: 'Status',
    intro:
      'This page describes the public surface of The Growth Project and ' +
      'how to reach a human if something is wrong. We do not currently ' +
      'publish live uptime metrics.',
    sections: [
      {
        heading: 'Public endpoints',
        paragraphs: ['The user-facing surface area today is small and intentionally so:'],
        bullets: [
          'https://app.trygrowthproject.com/signup — signup information and coaching invitations.',
          'https://app.trygrowthproject.com/download/ios — iOS download status.',
          'https://app.trygrowthproject.com/download/android — Android download status.',
          'https://app.trygrowthproject.com/join/:code — invite landing for a specific code.',
          'https://app.trygrowthproject.com/privacy, /consumer-health-privacy, /terms, /security, /status — these pages.',
          'https://app.trygrowthproject.com/health — operator-facing liveness check.',
        ],
      },
      {
        heading: 'Current status',
        paragraphs: [
          'As of the date above, the service is operating normally. This page is written by hand and does not change during an outage. If something does not work, write to us.',
        ],
      },
      {
        heading: 'Reporting an outage',
        paragraphs: [
          `If the app is not behaving as expected, email ${SUPPORT_EMAIL} with a brief description of what you tried and what you saw. Include screenshots if you can. ${SUPPORT_ANSWER_TEXT} ${NOT_FOR_EMERGENCIES_TEXT}`,
        ],
      },
      {
        heading: 'Planned maintenance',
        paragraphs: [
          'We aim to do planned maintenance at quiet times and to keep any break short. If we expect a longer one, we tell coaches by email first.',
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Roman and your safety (/roman-safety), 200 words at most.
//
// Says only what the code does today: the fixed answers are ROMAN_SAFETY_TEMPLATES
// (src/roman/guardrails/safety-router.ts), and RomanService.streamAssistantTurn gives
// them with no model call and tells nobody. Change the page with them
// (test/roman-safety-page.spec.ts).
// ---------------------------------------------------------------------------
function romanSafetyContent(): TrustPageContent {
  return {
    title: 'Roman and your safety — The Growth Project',
    headline: 'Roman and your safety',
    intro: 'Roman is an AI assistant inside the app: not a human, not a doctor and not your coach.',
    sections: [
      {
        heading: 'If you need help now',
        paragraphs: [
          'Do not wait for Roman. In an emergency, call 911. If you think about suicide or hurting yourself, call or text 988 in the United States, at any hour.',
        ],
      },
      {
        heading: 'What Roman answers',
        paragraphs: [
          'When a message sounds like one of these, Roman gives a fixed answer, not written by AI:',
        ],
        bullets: [
          'Suicide or self-harm: call or text 988, and call 911 if you are in immediate danger.',
          'A medical emergency: stop and call 911 now, or your local emergency number.',
          'Other serious symptoms: contact your doctor or prescriber today, and call 911 if they are severe.',
        ],
        closing: ['Roman can miss such a message.'],
      },
      {
        heading: 'Who sees the chat',
        paragraphs: [
          'Nobody watches the chat live, and nobody is told about these answers. Your coach cannot see the chat. TGP staff can access it only for support, safety and debugging.',
        ],
      },
      {
        heading: 'What Roman cannot do',
        paragraphs: [
          'Roman cannot call for help for you, and does not diagnose or treat anything. Answers can be wrong.',
        ],
      },
      {
        heading: 'If you are under 18',
        paragraphs: ['An AI chat may not be right for every person under 18.'],
      },
    ],
  };
}

export function renderTrustPage(page: TrustPage): string {
  const content =
    page === 'privacy'
      ? privacyContent()
      : page === 'consumer-health'
        ? consumerHealthContent()
        : page === 'terms'
          ? termsContent()
          : page === 'security'
            ? securityContent()
            : page === 'roman-safety'
              ? romanSafetyContent()
              : statusContent();
  return baseDocument(page, content);
}

function baseDocument(active: TrustPage, c: TrustPageContent): string {
  const title = escapeHtml(c.title);
  const headline = escapeHtml(c.headline);
  const intro = escapeHtml(c.intro);
  const reviewed = escapeHtml(POLICY_LAST_REVIEWED);
  const supportEmail = escapeHtml(SUPPORT_EMAIL);
  const supportEmailHref = escapeAttr(`mailto:${SUPPORT_EMAIL}`);

  const sections = c.sections.map(renderSection).join('\n');
  const footnote = c.footnote ? `\n  <p class="footnote">${escapeHtml(c.footnote)}</p>` : '';

  // The header nav surfaces every trust page from any of them so reviewers
  // and customers can move between them in one click.
  const nav = TRUST_NAV.map((item) => {
    const cls = item.page === active ? 'nav-link active' : 'nav-link';
    return `<a class="${cls}" href="${escapeAttr(safeHref(item.href))}">${escapeHtml(item.label)}</a>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="index,follow" />
<title>${title}</title>
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; padding: 0; background: #FBF8F3; color: #1F1B16; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; min-height: 100vh; padding: 32px 20px 64px; overflow-wrap: anywhere; }
  main { max-width: 720px; width: 100%; margin: 0 auto; text-align: left; }
  header.brand { display: flex; align-items: center; justify-content: space-between; margin-bottom: 40px; gap: 16px; flex-wrap: wrap; }
  header.brand .wordmark { font-family: "Iowan Old Style", Georgia, serif; font-weight: 500; font-size: 18px; letter-spacing: 0.02em; color: #1F1B16; text-decoration: none; }
  nav.trust-nav { display: flex; gap: 18px; flex-wrap: wrap; }
  nav.trust-nav .nav-link { color: #2C2C2C; text-decoration: none; font-size: 14px; }
  nav.trust-nav .nav-link.active { color: #1F1B16; text-decoration: underline; text-underline-offset: 6px; }
  nav.trust-nav .nav-link:hover { color: #1F1B16; }
  h1 { font-family: "Iowan Old Style", Georgia, serif; font-weight: 500; font-size: 40px; line-height: 1.1; letter-spacing: -0.01em; margin: 0 0 8px 0; }
  p.reviewed { margin: 0 0 28px 0; font-size: 12px; letter-spacing: 0.12em; text-transform: uppercase; color: #2C2C2C; }
  p.intro { font-size: 18px; line-height: 1.6; margin: 0 0 36px 0; color: #2C2C2C; }
  section { margin: 0 0 32px 0; }
  section h2 { font-family: "Iowan Old Style", Georgia, serif; font-weight: 500; font-size: 22px; line-height: 1.3; margin: 0 0 12px 0; color: #1F1B16; }
  section p { font-size: 16px; line-height: 1.6; margin: 0 0 12px 0; color: #2C2C2C; }
  section ul { margin: 0 0 12px 0; padding: 0 0 0 20px; }
  section li { font-size: 16px; line-height: 1.6; margin: 0 0 6px 0; color: #2C2C2C; }
  section p.links a { color: #2C4A36; text-decoration: underline; }
  p.footnote { margin: 40px 0 0 0; font-size: 13px; line-height: 1.55; color: #2C2C2C; font-style: italic; }
  footer.brand-footer { margin-top: 48px; padding-top: 24px; border-top: 1px solid #E8E1D4; font-size: 13px; color: #2C2C2C; display: flex; gap: 16px; flex-wrap: wrap; justify-content: space-between; }
  footer.brand-footer a { color: #2C2C2C; text-decoration: underline; }
</style>
</head>
<body>
<main>
  <header class="brand">
    <a class="wordmark" href="/help">The Growth Project</a>
    <nav class="trust-nav">${nav}</nav>
  </header>
  <h1>${headline}</h1>
  <p class="reviewed">Last reviewed ${reviewed}</p>
  <p class="intro">${intro}</p>
${sections}${footnote}
  <footer class="brand-footer">
    <span>The Growth Project</span>
    <span>${policyFooterLinks()}</span>
    <span><a href="${supportEmailHref}">${supportEmail}</a></span>
  </footer>
</main>
</body>
</html>`;
}

function renderSection(s: RenderedSection): string {
  const heading = escapeHtml(s.heading);
  const paragraphs = s.paragraphs.map((p) => `    <p>${escapeHtml(p)}</p>`).join('\n');
  const bullets =
    s.bullets && s.bullets.length > 0
      ? '\n    <ul>\n' +
        s.bullets.map((b) => `      <li>${escapeHtml(b)}</li>`).join('\n') +
        '\n    </ul>'
      : '';
  const closing = (s.closing ?? []).map((p) => `\n    <p>${escapeHtml(p)}</p>`).join('');
  const links =
    s.links && s.links.length > 0
      ? '\n    <p class="links">' +
        s.links
          .map((l) => `<a href="${escapeAttr(safeHref(l.href))}">${escapeHtml(l.label)}</a>`)
          .join(' · ') +
        '</p>'
      : '';
  return `  <section>
    <h2>${heading}</h2>
${paragraphs}${bullets}${closing}${links}
  </section>`;
}

/**
 * Footer links to the Privacy Policy and the Consumer Health Data Privacy
 * Policy. Shared with the help and status pages so every public page carries
 * the consumer health policy link (RCW 19.373.020: "prominently publish a
 * link ... on its homepage").
 */
export function policyFooterLinks(): string {
  return (
    `<a href="${escapeAttr(PRIVACY_POLICY_PATH)}">Privacy Policy</a>` +
    ' · ' +
    `<a href="${escapeAttr(CONSUMER_HEALTH_POLICY_PATH)}">Consumer Health Data Privacy Policy</a>` +
    ' · ' +
    `<a href="${escapeAttr(DELETE_ACCOUNT_HELP_PATH)}">Delete your account</a>`
  );
}

/**
 * Only site-relative paths, mailto: and https: URLs are rendered as links.
 * Anything else (javascript:, data:, protocol-relative //host) becomes "#".
 */
export function safeHref(href: string): string {
  if (/^\/(?!\/)[A-Za-z0-9/_-]*$/.test(href)) return href;
  if (/^mailto:[^\s"'<>]+$/i.test(href)) return href;
  if (/^https:\/\/[^\s"'<>]+$/i.test(href)) return href;
  return '#';
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}
