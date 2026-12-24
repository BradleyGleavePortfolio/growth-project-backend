/**
 * PAID-NO-ACCOUNT-BE: "A client paid on the web and has no account" in docs/runbooks/money-alerts.md,
 * followed to the letter on a real database.
 *
 * Ana pays on Kim's web pay page and the login service is down. `follow` is the person who gets the
 * alert: it does a thing only when the page says so, in these words, and goes back only to the step
 * the page names, so a sentence that is missing changes what is done or what Ana has at the end.
 * `settle` reads "A client paid twice", the part above it. The two database commands are run as they stand
 * there. The checkout, the webhook dispatcher, both one-minute jobs, the refund and the paid-twice
 * code are real; Stripe, the login service and the mail provider are doubles. The Dashboard search
 * finds an object by a value in its metadata.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service';
import { retryCloseOtherAttempts } from '../../src/checkout/close-other-attempts';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../../src/checkout/purchase-split-handler.service';
import { RefundDisputeHandlerService } from '../../src/checkout/refund-dispute-handler.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { mintBuyerToken, recoverySecretKey } from '../../src/storefront/buyer-check';
import { GuestCheckoutReconciliationService } from '../../src/storefront/guest-checkout-reconciliation.service';
import { GuestCheckoutService } from '../../src/storefront/guest-checkout.service';
import { LostWebhookReconcileService } from '../../src/storefront/lost-webhook-reconcile.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { sentryEvents } from '../support/sentry-events';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('paid-no-account-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Json = Record<string, any>;
type Pack = { id: string; token: string; cents: number };
const COACH = randomUUID();
const [ONCE, MONTHLY]: Pack[] = [9900, 4900].map((cents) => ({
  ...{ id: randomUUID(), token: randomBytes(24).toString('base64url').slice(0, 21), cents },
}));

const PAGES: Record<string, string> = {"money-alerts.md": "# Money alerts: what to do\n\nThis page covers six alerts about money that need a person. Each arrives as a Sentry issue, one issue per case. The\nserver never refunds a client by itself.\n\n**Two more are on another page.** `TRIAL_CONFLICT_CANCEL_FAILING` and `TRIAL_CONFLICT_SUPERSEDED` are about a second free\ntrial with the same coach. What to do is at the end of [stripe-setup.md](../stripe-setup.md), under \"Runbook: free-trial\nalerts\". They arrive without the sale's id: ask engineering for it, with the code and the time of the alert. The server\nlog has it.\n\n**Three of the six come only from older sales,** so you may never see them: `REFUND_TRANSFER_REVERSAL_REVIEW`,\n`DISPUTE_TRANSFER_REVERSAL_STUCK` and `TRANSFER_REVERSAL_UNATTRIBUTED`.\n\n## Read the issue\n\n1. The tag `code` says which alert it is. Go to that heading below.\n2. The ids are under **Additional Data**. They are our own ids, not Stripe's, and hold nothing private. `runbook` names\n   the page to follow.\n3. To find a sale, paste its id into the search bar of TGP's Stripe Dashboard, in live mode.\n   - A web checkout id finds the client's payment itself when the package is paid once. For a plan that renews it finds\n     the subscription, and for a new buyer the customer too: open the payment from there.\n   - A `purchase_id` finds the transfer that sent the coach's share of that sale. Its description reads \"TGP coach payout\n     for charge\" and an id. That id is the client's payment: paste it into the search to open it. On a team there can be a\n     second transfer, \"TGP head-coach split for purchase\" and our id. That one is the head coach's share.\n\n**The search finds no transfer.** The coach's share of that sale was not sent. The client's payment still went through.\nEither the share waits, for Stripe's fee or for the coach's Stripe account, and the server keeps trying. Or there was\nnothing to send: the whole share was held for an earlier refund or chargeback, or the payment was already given back.\nSearch again after 30 minutes. Still nothing: send the id to engineering and ask for the payment.\n\n## A client paid twice\n\nCode `ONE_TIME_PAID_TWICE`. A client paid twice for the same one-time package. Give back one payment, never both. One\nperson does all the steps, and nobody else refunds.\n\n- `purchase_id`: the payment to keep.\n- `paid_twice_id`: the payment to give back.\n- `paid_twice_kind`: `purchase` is a sale in the app or on Stripe's checkout page, `web_checkout` is the web pay page.\n\n**Is there also an alert `WEB_PAID_NO_ACCOUNT` for one of these two payments?** Its `web_checkout_id` stands under\n**Metadata** on that payment, as `guest_checkout_id`. Then go by the next part, \"A client paid on the web and has no\naccount\", and not by this one. One refund settles both alerts. Did that refund already settle another alert like this\none? Then go by this part.\n\n1. Open both payments in the Stripe Dashboard, as above. **Stop if either of the two is already refunded in full, has a\n   refund in progress, or has a dispute.** A second one back ends access.\n   - **Refunded in full:** press nothing more, unless it was refunded for another alert (step 3, last line).\n   - **A refund in progress:** it can take days, and it can fail. Press nothing more, and look again until it has\n     arrived. If it failed, it does not count: start again at step 1.\n   - **A dispute or an inquiry:** go to the end of this part.\n   - **Both refunded or in progress, or access off with no dispute:** tell engineering at once, with both ids.\n2. Open the client's **Payments** in the app. **Stop if fewer than two payments of this package have a Refund button.**\n   Press nothing and ask engineering. On a team, only the head coach can press Refund. Not your client? In the\n   Dashboard, an app payment names the client, and its transfer the coach's account. Ask that coach, or on a team the\n   head coach, to look and not to press Refund. A web payment has the buyer's name and email.\n3. Look at both payments again just before you press. Then refund one in full:\n   - **A part of one was already given back:** refund the rest of that same one. The app says \"Refunding the rest\".\n   - **One alert, and both cost the same: either one may go back.** In the app, press **Refund** beside one of the two.\n     The button says \"and end access\". That is about this purchase only: the other one keeps the client in.\n   - **They cost different amounts, or it is not your client:** refund `paid_twice_id` in the Dashboard.\n   - **More than one alert for this client and package, whatever `purchase_id` they carry:** one refund for each alert:\n     one payment always stays. In the Dashboard, give back exactly each `paid_twice_id`. A refund made for the other\n     alert is no reason to stop.\n4. Tell the client that one payment is on its way back. Check both again, in the Dashboard too. The kept one reads \"Paid\n   once. Nothing more is charged.\" and the other one \"Refunded in full, so access to this plan has ended.\" While it says\n   \"refund in progress\", go by step 1. The client's **Payments** page does not show a dispute; the coach's Money page\n   and Needs attention do. Both went back, and neither one for another alert? Tell engineering at once.\n\n**Where access shows.** The coach opens **Packages**, the package, then **View subscribers**. Access is on while one of\nthe client's lines there says \"Paid\" and \"Access active\". A line that says \"Status: disputed\" gives no access until the\ndispute is won or the inquiry is closed in our favor, also when \"Access active\" stands beside it.\n\n**One of the two has a dispute.** An inquiry counts too: that is a question from the bank, before any money is taken.\nOne goes back, never both. Take the first line that fits:\n\n- **You already won the dispute:** it is over and does not count. No other reason to stop in step 1? Go on with step 2.\n- **Either one was refunded, or its refund is in progress:** do not accept it and refund nothing. That refund is part of\n  your proof. [Answer the bank](answer-a-dispute.md#5-answer-the-bank) once, with the coach's proof too (section 4\n  there). Access can be off until the bank agrees. Still off then, or the bank did not agree? Tell engineering.\n- **Both have one, or one was lost before:** accept only one of them, ever, and answer the other one. A lost one counts\n  as accepted: nothing more goes back. Of two inquiries, refund only one. While the bank looks at the other one, access\n  is off, as in the line above. Both lost? Tell engineering at once.\n- **An inquiry, no refund of either one, not even in progress, and no dispute on the other one:** in the Dashboard,\n  refund that payment in full, and nothing else. Say so in your answer to the bank. Access still off? Tell engineering.\n- **A dispute, no refund of either one, not even in progress, and no dispute on the other one:** open it in Stripe and\n  choose **Accept dispute**. It cannot be undone. Do not refund the other one. Access still off? Tell engineering.\n\n## A client paid on the web and has no account\n\nCode `WEB_PAID_NO_ACCOUNT`. Somebody paid on a coach's web pay page, and the server could not finish the sale. It tried\nfive times and stopped. TGP has the money. The buyer has no account, or an account without this purchase, and got no\nmail. The coach was not told.\n\nWithin a day the buyer gets the account or the money back, never both and never neither. One person does all the steps,\nin this order. The server can still finish the sale by itself, when a notice from Stripe comes late. So refund nothing\nbefore a step says so.\n\n- `web_checkout_id`: the web checkout of this payment.\n- `stopped_at`: what did not answer. `login_service` is the sign-in service, `coach_account` the coach's Stripe account\n  and `database` the server's own database. `unknown` is anything else.\n\n1. **Find the payment** with `web_checkout_id`, as above. It has the buyer's name, email and phone. For a plan, the\n   search may find only the subscription and no customer. Then the buyer was a client of TGP before: the account is\n   there, and only this plan is missing. The steps stay the same. Now take the line that fits:\n   - **Refunded in full, or a dispute that was lost or accepted:** the buyer has the money. For a plan, cancel its\n     subscription in Stripe too, at once and with no refund, if it still runs. Then nothing is left to do.\n   - **A refund in progress:** press nothing. Look again every day until it has arrived or failed.\n   - **A refund that failed or was canceled:** the first time, refund the payment again, in full. The second time, write\n     to the buyer, and ask Stripe's support for another way to pay it back. The server makes no account from this payment\n     any more. Look again every day until the money has arrived.\n   - **A dispute or an inquiry that is still open:** refund nothing here. Go by\n     [answer-a-dispute.md](answer-a-dispute.md). This payment may never have become a plan: section 3 there says what\n     to do then. When the bank has decided, start again at step 1 here.\n   - **None of these:** go to step 2.\n2. **Did the buyer pay twice?** Paste the buyer's email into the search. Look for another payment for the same package,\n   from the day before this one or later. The id of the package stands under **Metadata**, on the subscription for a\n   plan. Do not count a payment that failed, was refunded in full, has a refund in progress or has a dispute.\n   - **There is none:** the buyer paid once. Go to step 3.\n   - **There is one:** the buyer paid twice. Look if that payment has an alert like this one too. Its web checkout id\n     stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it with the `web_checkout_id`\n     of the other `WEB_PAID_NO_ACCOUNT` alerts. Then go to step 3.\n3. **Ask for the status of the row.** Send `web_checkout_id` to engineering and ask: \"What is the status of this row?\"\n   Do both payments have an alert? Send both ids. No answer by the end of the day? Refund nothing without it. Write to\n   the buyer that it takes a day longer, and ask again in the morning. The answer is one word for each id. Do what\n   stands beside it:\n   - `converted`: the server made the account from this payment after all. The buyer has the package and the mail.\n     Refund it only if the buyer paid twice. Go to step 4.\n   - `conversion_failed_terminal`: the server has stopped. The buyer has nothing for this payment yet. Go to step 4.\n   - `conversion_failed_retryable` or `paid`: the server is trying right now. Wait, and refund nothing. Ask again after\n     ten minutes.\n   - `refunded`: the server makes no account from this payment any more. Go back to step 1 and see where the refund is.\n   - `disputed`: the bank asked for the money, and the server makes no account from this payment any more. Is it still\n     open, or was it lost? Go back to step 1. Was it won, or was the inquiry closed? TGP has the money: give the money\n     back.\n   - **No such row:** the id is not right. Copy it again from the alert, and ask again.\n4. **Paid twice: give one back first,** as under \"Give the money back\" below. Paid once? Go to step 5.\n   - **Only this payment has an alert:** give this one back, never the other one. Then you are done with this alert. The\n     other one gives the buyer the package. If it cannot, an alert of its own comes. Does the buyer have another coach?\n     Then only the coach who sold it is told, \"Refund needed\": refund that one too. \"A client paid twice\" can name either\n     of the two: one refund settles both alerts.\n   - **Both have an alert:** keep one, and give the other one back. Keep the one that says `converted`. Does neither say\n     so, or do both? Keep the older one, but never one that says `refunded` or `disputed`. Then do step 5 for the one you\n     keep, and for that one alone.\n5. **Paid once, or the payment you keep.** Take the first line that fits, and only that one:\n   - **It says `converted`:** done. Do not refund it. The mail can speak of an existing account and name no password.\n     Write to the buyer: without a password, open the app and tap **Forgot password?**\n   - **The cause is gone: give the account.** For `login_service`, look at\n     [Supabase's status page](https://status.supabase.com). For the others, ask engineering. First do step 2 once more:\n     the buyer can have paid again while you waited.\n   - **The cause is still there:** look again every hour. At the end of the day, do step 3 once more. The same answer?\n     Give the money back.\n\n**Give the account.** Send the `web_checkout_id` of the payment you keep to engineering and ask for five more tries. The\nserver makes the account, or adds the purchase to the one that is there, and sends the welcome mail. The buyer pays\nnothing now. Refund nothing until engineering tells you the new status, about ten minutes later:\n\n- `converted`: done, as in step 5.\n- `conversion_failed_terminal`: the five new tries failed as well. Give the money back.\n- **Anything else:** do what step 3 says for it.\n\n**Give the money back.** Refund the payment in full in the Dashboard. The server tells the coach, and stops the charges\nof a plan. No account can come from this payment any more. Write to the buyer, at the email on the payment, that the\nmoney is on its way back. Look again every day until it has arrived. If it fails, go by step 1.\n\n**For engineering: the status of the row.** This has no screen. Run it on the database of the live server, and tell the\nowner the status, word for word. No row? Tell the owner that too.\n\n```sql\nSELECT status, last_error FROM \"GuestCheckout\" WHERE id = '<web_checkout_id>';\n```\n\n**For engineering: five more tries.** Only when the owner asks for them:\n\n```sql\nUPDATE \"GuestCheckout\" SET status = 'conversion_failed_retryable', retry_count = 0\nWHERE id = '<web_checkout_id>' AND status = 'conversion_failed_terminal' AND created_user_id IS NULL;\n```\n\n- **One row changed:** the server tries again within two minutes. After about ten minutes, run the first command again\n  and tell the owner the status. One payment rings once for good: when the five new tries fail as well, no second alert\n  comes.\n- **No row changed:** the id is wrong, or something happened since the alert. Change nothing else. Run the first command\n  and tell the owner what it says.\n\n## A refund still owes the head coach's share\n\nCode `REFUND_TRANSFER_REVERSAL_REVIEW`. A client of a team was refunded, and for 23 hours the head coach's share could\nnot be taken back. The client has the money. `charge_refund_id` is the refund and `purchase_id` the sale.\n\nSend both ids to engineering, and ask for it to be done within one business day. The steps are in\n[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md): two calls to the server that have no screen. The\nclient's access does not change.\n\n## A lost chargeback still owes the head coach's share\n\nCode `DISPUTE_TRANSFER_REVERSAL_STUCK`. The bank gave a client the money back, and for 23 hours the head coach's share\ncould not be taken back. `charge_dispute_id` is the dispute and `purchase_id` the sale.\n\nDo not reverse the transfer by hand. The server keeps trying, unless Stripe refused it once: then it does not send it\nagain. Send both ids to engineering. The steps are under \"Lost chargebacks\" in\n[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not change.\n\n## A transfer was reversed and nothing explains it\n\nCode `TRANSFER_REVERSAL_UNATTRIBUTED`. Stripe took back part of a head coach's share, and no refund or chargeback of that\nsale owes it. This is almost always a reversal made by hand in the Dashboard. `purchase_id` is the sale, and finds the\ntransfer in the Dashboard search. `connect_transfer_id` is our own id of the transfer: the search may not find an old one\nby it.\n\nAsk who made it and for which refund. Then send the ids and the answer to engineering: the step that records it is a call\nto the server that has no screen. It is under \"Stripe total above the recorded total\" in\n[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not change.\n\n## The retry run itself failed\n\nCode `REFUND_TRANSFER_REVERSAL_SWEEP_FAILED`. The run that takes back head-coach shares every 15 minutes stopped early.\nNo sale is named, because the run failed before or between sales. `error_class` says why: `stripe`, `database`,\n`ledger_write_conflict` or `unknown`.\n\nOne event needs nothing: the next run starts again from the same list and sends no reversal twice. If the issue still\ngrows after an hour, look at [Stripe's status page](https://status.stripe.com) for `stripe`, and send the `error_class` and\nthe time to engineering for the others. No client loses access.\n\n## A dispute was won\n\nThis is an email, not a Sentry issue: \"A dispute was won\". It comes once for each dispute that the bank decides for the\ncoach: at the win, or with a daily check at 11:00 UTC when the answer needs longer, four days later at most. A lost dispute\nand an inquiry send none. It names the coach, with our coach id, the amount and the day of the payment. Take the line that\nfits what it says under \"What happens by itself\":\n\n- **Nothing was taken:** do nothing. Stripe can keep its dispute fee; that is not paid back.\n- **The share goes back:** do nothing. To see it, do steps 1 and 2. The transfer is smaller than the share, or missing,\n  if the share was only held, or if the coach owed on another sale. Missing after one day and none of these? Tell\n  engineering.\n- **Still owed:** a person has to pay. Do all the steps, in this order.\n- **The server cannot tell:** do steps 1 and 2. If the transfer is not there, send the email to engineering and ask how\n  much is owed. Pay nothing before that.\n\n1. Sign in to TGP's Stripe account, in live mode. Open\n   [Connected accounts](https://dashboard.stripe.com/connect/accounts) and search for the coach's name. Nothing, or not\n   sure that it is the right one? Stripe can have another name: search for the coach id from the email. Open the account.\n2. Look for a transfer from after the dispute closed with the text \"TGP coach payout reinstated after dispute\", the\n   purchase id from the email behind it, and the amount from the email's step 1 or less. Another id is another sale. One\n   transfer counts for one dispute only: a plan that repeats has the same id every month. No id in the email, or no\n   email? Go by the day. **It is there:** the coach is paid. Stop.\n3. Open [Disputes](https://dashboard.stripe.com/disputes) and choose the won one with the amount from the email. Check\n   there, or in the list on the Balances page (step 4), that Stripe gave this money back to TGP. Not back yet? Stop, and\n   start again at step 1 the next day. Not sure? Ask Stripe's support before you pay.\n4. Open [Balances](https://dashboard.stripe.com/balance), then the **Transfers** tab, and click **New**. Choose the\n   coach's account and send exactly the amount that is still owed, once. The login needs the Administrator role. The\n   amount can be higher than the coach's share of the sale: it also makes up for what the server took, or will still\n   take, from later sales. **Stripe refuses it?** Then nothing was sent, and you can try again:\n   - **TGP's balance is too low:** on the same page, click **Add to balance**, then **Payments balance**. It can take\n     some days to arrive. Then start again at step 1.\n   - **The account cannot take transfers:** ask the coach to finish **Get paid** in the app. Then start again at step 1.\n   - **Another reason, or the email says \"Deleted user\":** send the email to engineering, with the reason Stripe gives.\n5. On the same day, send the email to engineering, with what you paid and when. They write it in the books, so that the\n   server does not pay it a second time.\n\n**The email names the head coach?** That happens on a team. Do the steps for the head coach's account too.\n\n**Neither the name nor the coach id finds an account?** Then there is none to pay to. Ask the coach to finish **Get\npaid** in the app, and start again at step 1. The email says \"Deleted user\"? Send it to engineering instead.\n\n**No email, but Stripe says won?** Wait, four days at most: a check each day at 11:00 UTC sends what did not go out, and\nit waits while a transfer to the coach is still on its way. Still none? Do steps 1 and 2, and tell engineering. The\naddress is in the server setting `OWNER_ALERT_EMAIL`.\n", "answer-a-dispute.md": "# Answer a dispute (for the TGP owner)\n\nClients pay on TGP's own Stripe account, so TGP answers the bank. The coach has no place in Stripe to do it. Follow the\nsections in order. An **inquiry** is a question from the bank before a dispute. It has taken no money yet.\n\n## Before the first live sale\n\n1. Sign in to Stripe with the login that should get the emails. Each login turns its own emails on.\n2. Open [Communication preferences](https://dashboard.stripe.com/settings/communication-preferences) and turn on the\n   email for disputes. Check which inbox it reaches.\n3. An inquiry may send no email. Stripe has a ready Workflow that sends one: in [Stripe's\n   guide](https://docs.stripe.com/disputes/how-disputes-work#inquiries), open \"notify your team about dispute\n   inquiries\". Choose who gets the email, then publish it in live mode.\n4. Do not sign up for Stripe's dispute prevention before engineering has proven its \"prevented\" events in test mode.\n\n## 1. Look at the clock\n\nWith that email on, Stripe writes to you when a dispute opens. A proof email from a coach in the support inbox means the\nsame: open Stripe now, even if Stripe sent nothing. The server emails you about a dispute only when it is won.\n\n1. In TGP's Stripe account, in live mode, open [Disputes](https://dashboard.stripe.com/disputes) and choose the one\n   marked as needing a response. If it is not there, it may be an inquiry: look on the Transactions page.\n2. Read the reason, what the client told the bank, and the exact date and time the answer is due. Banks usually give 7\n   to 21 days. No answer by then loses the dispute, and the money is gone.\n\n**Less than two days left:** wait for nobody. Do sections 2 and 3 now, and write to the coach at once. Answer before the\ntime runs out, even without proof. Use what Stripe shows: the sale, its date, the buyer's name and email, refunds.\n\n## 2. Look for a refund\n\nAccepting a dispute gives the client the money. If the payment was already refunded, the client is paid twice.\n\n1. Open the payment and look for an earlier refund. One in progress counts too.\n2. **All or part of it was already refunded:** do not accept. Note the date and the amount of the refund as the proof.\n   Count against what the bank asks for, which can be more than this payment:\n   - All of it: go to section 5.\n   - Only a part: go on. The refund proves only that part. The coach's proof is for the rest, and one answer holds both.\n3. **No refund, or one that failed or was canceled:** go on. Stripe allows no separate refund while a dispute is open.\n4. Search Stripe for the client's email. It is on the payment or its customer. Look at the client's other payments too.\n5. **Paid twice for one package?** TGP then has an alert, \"one-time package paid twice\". Without it, it can be a second\n   sale or the next month of a plan: ask the coach in section 3 before you accept, and not to press Refund. See\n   [A client paid twice](money-alerts.md#a-client-paid-twice). In short, one payment goes back, never both:\n   - One was refunded, is being refunded or lost a dispute: do not accept, do not refund. Go on. It is proof too.\n   - Both are disputed: accept one, never both. Go on, and answer the other.\n   - None of these: the client is right. Accept the dispute, or refund an inquiry in full in the Dashboard and say so in\n     your answer.\n\n## 3. Find the coach and the client\n\n1. The payment is made on behalf of the coach's connected account. Open that account: the coach's email is on it. Write\n   to that address, not to whoever sent the proof. If the payment names no connected account, go to section 7.\n2. Find the client:\n   - **A one-time sale on the web pay page:** the payment has the buyer's name and email. Match those first, then the\n     amount, the date and the coach.\n   - **A plan that repeats:** match by the client's name. The coach sees the disputed amount and the bank's deadline in\n     the app under Money, Needs attention.\n   - **A one-time sale in the app:** the client is the customer on the payment.\n3. Write to the coach now. Name the client, the amount and the day. Ask which sale it is, and for the proof below.\n\n**The payment never became a plan,** for example because the buyer already had another coach. The coach can tell: under\nMoney, See all charges, Disputed, no row fits this payment, by name or by amount and day. The name can differ: a client\nwho had an account keeps the old one, and a deleted one reads \"Deleted user\". A plan that repeats shows the day it was\nbought. There may also be a notice titled \"Refund needed\". If the payment was not refunded, there is nothing to prove:\n\n- **A dispute:** accept it. Not sure, and no time to ask? Do not accept. Answer.\n- **An inquiry:** do not accept it. Refund the payment in full in the Dashboard, and say so in your answer.\n- **It repeats:** once you accept or refund, cancel its subscription in Stripe too, at once and with no refund.\n\n## 4. Collect proof from the coach\n\nThe app has already asked the coach for proof, but it does not name the client. If a proof email names nobody, ask for\nthe client's name. If nothing has arrived after a day, write to the coach again. Ask for:\n\n- the program built for the client, with dates\n- session dates, the dates of check-ins (not what is in them), and messages that show the client used the coaching\n- what the client agreed to at sign-up, any refund or cancellation talk, and anything that answers the bank's reason\n\n## 5. Answer the bank\n\n1. On the dispute, choose **Respond to dispute**, add the proof (section 4) and any refund, and check it. Send only what\n   shows the sale and the coaching. Leave out health details and body photos.\n2. Stripe may offer two ways. A manual answer to a dispute can carry a fee, which comes back if you win. Smart Disputes\n   has no such fee, but Stripe keeps a percentage of the amount if you win.\n3. Send it once: when it is complete, or before the time runs out. After it is sent it cannot be changed or added to.\n4. Answer an inquiry the same way, and soon: that can stop it becoming a dispute. A dispute after it needs a new answer.\n5. Stripe emails the result. The bank can take up to 3 months.\n\nChoose **Accept dispute** only when the client should have the money back and nothing was refunded, not even a second\npayment for the same package. It cannot be undone. For an inquiry, refund the payment in full in the Dashboard instead.\n\n## 6. Afterwards: leave the coach's share to the server\n\nNever reverse or send the coach's share by hand. The books can fall out of step, and the coach can be paid twice.\n\n- **When the bank takes the money:** usually as the dispute opens. The server takes the coach's share back, and the head\n  coach's share on a team sale. What it cannot take back is held from the next sale. An inquiry moves nothing.\n- **Won:** the server pays the share back, less any fee Stripe kept, releases the hold, and emails you. Look on the\n  coach's account, not on the payment, for a new transfer that starts with \"TGP coach payout reinstated after dispute\".\n  Only when the email says \"Still owed\" does a person pay: see [A dispute was won](money-alerts.md#a-dispute-was-won).\n- **Lost:** nothing more is taken. The coach is told it closed for the client. If a part was refunded before, Stripe can\n  still give that part back: look there, and check the coach's share as after a win.\n- **The client's access:** a dispute or an inquiry ends it. A win, or an inquiry closed in our favor, gives it back on a\n  one-time sale. A plan that repeats needs the coach's restart. The buyer never got an account? Then nothing is left to do, see [the alert](money-alerts.md#a-client-paid-on-the-web-and-has-no-account).\n\n## 7. A coach's own purchase\n\n**No connected account on the payment:** it is a coach's own purchase from TGP, such as AI credits. This page is not for\nit. That it never became a plan is no reason to accept. Ask engineering what was delivered, then do section 5 in time.\n"};
const runbook = (name: string) => PAGES[name];
const [, PART = ''] = runbook('money-alerts.md')
  .split('\n## ')
  .map((part) => part.split('A client paid on the web and has no account\n'))
  .find((part) => part.length > 1) ?? [''];
const WORDS = PART.replace(/\s+/g, ' ');
const [TWICE = ''] = (runbook('money-alerts.md').split('\n## A client paid twice\n')[1] ?? '')
  .replace(/\s+/g, ' ')
  .split(' ## ');
const DISPUTE_PAGE = runbook('answer-a-dispute.md').replace(/\s+/g, ' ');
const blocks = [...PART.matchAll(/```sql\n([\s\S]*?)```/g)].map((block) => block[1]);
const [SET_BACK = '', LOOK = ''] = ['UPDATE', 'SELECT'].map((word) =>
  blocks.find((sql) => sql.startsWith(word)),
);
/** The reader does a thing only when the page says so. */
const says = (sentence: string) => WORDS.includes(sentence);
/** What the page only tells: read where it is true. */
const page = (sentence: string) => expect(WORDS).toContain(sentence);

/** The longer lines the reader goes by, each whole. */
const LINES = {
  back: '**Refunded in full, or a dispute that was lost or accepted:** the buyer has the money.',
  cancel:
    'For a plan, cancel its subscription in Stripe too, at once and with no refund, if it still runs. Then nothing is left to do.',
  pending:
    '**A refund in progress:** press nothing. Look again every day until it has arrived or failed.',
  failed:
    '**A refund that failed or was canceled:** the first time, refund the payment again, in full.',
  failedTwice:
    "The second time, write to the buyer, and ask Stripe's support for another way to pay it back.",
  bank: '**A dispute or an inquiry that is still open:** refund nothing here. Go by [answer-a-dispute.md](answer-a-dispute.md). This payment may never have become a plan: section 3 there says what to do then.',
  decided: 'When the bank has decided, start again at step 1 here.',
  twin: 'Look if that payment has an alert like this one too. Its web checkout id stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it with the `web_checkout_id` of the other `WEB_PAID_NO_ACCOUNT` alerts.',
  ask: '3. **Ask for the status of the row.** Send `web_checkout_id` to engineering and ask: "What is the status of this row?"',
  noAnswer:
    'No answer by the end of the day? Refund nothing without it. Write to the buyer that it takes a day longer, and ask again in the morning.',
  converted:
    '`converted`: the server made the account from this payment after all. The buyer has the package and the mail. Refund it only if the buyer paid twice. Go to step 4.',
  stopped:
    '`conversion_failed_terminal`: the server has stopped. The buyer has nothing for this payment yet. Go to step 4.',
  tries:
    '`conversion_failed_retryable` or `paid`: the server is trying right now. Wait, and refund nothing. Ask again after ten minutes.',
  refunded:
    '`refunded`: the server makes no account from this payment any more. Go back to step 1 and see where the refund is.',
  won: 'Was it won, or was the inquiry closed? TGP has the money: give the money back.',
  noRow: '**No such row:** the id is not right. Copy it again from the alert, and ask again.',
  onlyThis:
    '**Only this payment has an alert:** give this one back, never the other one. Then you are done with this alert. The other one gives the buyer the package.',
  otherCoach:
    'Does the buyer have another coach? Then only the coach who sold it is told, "Refund needed": refund that one too.',
  older: 'Does neither say so, or do both? Keep the older one',
  neverKeep: ', but never one that says `refunded` or `disputed`.',
  gone: "**The cause is gone: give the account.** For `login_service`, look at [Supabase's status page](https://status.supabase.com). For the others, ask engineering.",
  again: 'First do step 2 once more: the buyer can have paid again while you waited.',
  hourly: '**The cause is still there:** look again every hour.',
  evening: 'At the end of the day, do step 3 once more. The same answer? Give the money back.',
  kept: '**Give the account.** Send the `web_checkout_id` of the payment you keep to engineering',
  fiveMore: 'to engineering and ask for five more tries.',
  wait: 'Refund nothing until engineering tells you the new status, about ten minutes later:',
  moved:
    '**One row changed:** the server tries again within two minutes. After about ten minutes, run the first command again and tell the owner the status.',
  notMoved:
    '**No row changed:** the id is wrong, or something happened since the alert. Change nothing else. Run the first command and tell the owner what it says.',
  failedAgain:
    '`conversion_failed_terminal`: the five new tries failed as well. Give the money back.',
  oneEach: 'Did that refund already settle another alert like this one? Then go by this part.',
  letter: 'Write to the buyer, at the email on the payment, that the money is on its way back.',
};
const [RETRYABLE, TERMINAL] = ['conversion_failed_retryable', 'conversion_failed_terminal'];
const DAY = 86_400_000;
const PACKS: Array<[string, Pack]> = [
  ['paid once', ONCE],
  ['a plan', MONTHLY],
];
/** What a buyer has at the end. */
const NOTHING = { account: false, packages: 0, mails: 0, refunds: 0 };
const ACCOUNT = { account: true, packages: 1, mails: 1, refunds: 0 };
const MONEY = { ...NOTHING, refunds: 1 };

(DB_URL ? describe : describe.skip)('a client paid on the web and has no account', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const events = sentryEvents();
  const stripe = new Map<string, Json>();
  /** Plans whose charges the server stopped, and those a person ended. */
  const paused: string[] = [];
  const ended: string[] = [];
  /** Each time the server asked the login service for an account, by email. */
  const asked: string[] = [];
  const logins = new Map<string, string>();
  const told: string[] = [];
  const titles: string[] = [];
  const mails: Json[] = [];
  let loginDown = false;
  let guests: GuestCheckoutService;
  let billing: BillingService;
  let job: GuestCheckoutReconciliationService;
  let poll: LostWebhookReconcileService;
  let config: Json;

  const make = (kind: string, prefix: string, over: Json) => {
    const id = `${prefix}_${randomUUID().slice(0, 13)}`;
    stripe.set(id, { id, kind, ...over });
    return stripe.get(id)!;
  };
  const api = {
    createPaymentIntent: async (a: Json) =>
      make('payment', 'pi', { client_secret: `secret_${randomUUID()}`, metadata: a.metadata }),
    createCustomer: async (a: Json) => make('customer', 'cus', { metadata: a.metadata }),
    createProduct: async () => ({ id: `prod_${randomUUID()}` }),
    createPrice: async () => ({ id: `price-${randomUUID()}` }),
    createSubscription: async (a: Json) => {
      const first = make('payment', 'pi', { client_secret: `secret_${randomUUID()}` });
      const sub = make('subscription', 'sub', { metadata: a.metadata, first: first.id });
      return { ...sub, status: 'incomplete', latest_invoice: { payment_intent: first } };
    },
    retrieveSubscription: async (id: string) => ({ ...stripe.get(id), status: 'active' }),
    retrievePaymentIntent: async (id: string) => ({ ...stripe.get(id) }),
    retrieveCharge: async (id: string) => ({ id, payment_intent: id.slice(3), receipt_url: null }),
    pauseSubscriptionCollection: async (a: Json) => void paused.push(a.subscriptionId),
    listOpenInvoices: async () => [],
  };

  /** Pay on the web page of this package: the form, then the card. Stripe's notice comes after. */
  const pays = async (email: string, pack: Pack, { hears = true } = {}): Promise<Json> => {
    const form = {
      ...{ guest_name: 'Ana Buyer', guest_phone: '+14155550100', guest_email: email },
      ...{ idempotency_key: randomUUID() },
      buyer_token: mintBuyerToken(recoverySecretKey(stub(config)), email, pack.token),
    };
    const { payment_intent_id: id } = await guests.createIntent(pack.token, form);
    // The pay page sends name, email and phone with the card.
    const payment = stripe.get(id)!;
    Object.assign(payment, { status: 'succeeded', email, pack, day: Date.now() });
    if (hears) await notice(id);
    return payment;
  };
  let notices = 0;
  const notice = (id: string) => {
    const object = { id, metadata: stripe.get(id)!.metadata ?? {}, latest_charge: `ch_${id}` };
    notices += 1;
    return billing.handleEvent({
      ...{ id: `evt_${notices}_${id}`, type: 'payment_intent.succeeded', data: { object } },
    });
  };
  /** The one-minute job, a minute apart, for as long as the page says. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      await prisma.guestCheckout.updateMany({
        where: { package_id: { in: [ONCE.id, MONTHLY.id] }, last_retry_at: { not: null } },
        data: { last_retry_at: new Date(Date.now() - 61_000) },
      });
      await job.run();
    }
    for (let i = 0; i < 50; i += 1) await new Promise((done) => setTimeout(done, 2));
  };
  const alerts = async (code = 'WEB_PAID_NO_ACCOUNT') =>
    (await events()).filter((event) => event.tags?.code === code).map((event) => event.extra);

  /** The Dashboard search: a value in the metadata, or the email on a payment. */
  const search = (text: string) =>
    [...stripe.values()].filter(
      (o) => Object.values(o.metadata ?? {}).includes(text) || o.email === text,
    );
  /** The payment behind what the search found. */
  const paymentOf = (found: Json[]): Json => {
    const plan = found.find((o) => o.kind === 'subscription');
    return plan ? stripe.get(plan.first)! : found.find((o) => o.kind === 'payment')!;
  };
  const command = (sql: string, id: string) => sql.replace('<web_checkout_id>', id);
  const setBack = (id: string) => prisma.$executeRawUnsafe(command(SET_BACK, id));
  const look = async (id: string): Promise<string> =>
    (await prisma.$queryRawUnsafe<Json[]>(command(LOOK, id)))[0]?.status ?? 'no such row';
  /** What Stripe tells the server about this charge. */
  const tell = (type: string, payment: Json, object: Json) => {
    notices += 1;
    const about = { charge: `ch_${payment.id}`, payment_intent: payment.id, ...object };
    const id = `evt_${notices}_${payment.id}`;
    return billing.handleEvent({ id, type, data: { object: about } });
  };
  /** A refund in full. Stripe counts one that is still on its way. */
  const refund = async (payment: Json, status = 'succeeded') => {
    payment.refund = status;
    const amount = payment.pack.cents;
    const data = [{ id: `re_${notices}_${payment.id}`, amount, status }];
    await tell('charge.refunded', payment, {
      ...{ id: `ch_${payment.id}`, amount, amount_refunded: amount },
      refunds: { data, has_more: false },
    });
  };
  const refundEnds = async (payment: Json, status: string) => {
    payment.refund = status;
    if (status !== 'succeeded') payment.fails = (payment.fails ?? 0) + 1;
    await tell('charge.refund.updated', payment, { id: `re_${payment.id}`, status });
  };
  /** The bank asks: a dispute, or an inquiry. */
  const asks = async (payment: Json, status = 'needs_response') => {
    payment.dispute = 'open';
    const object = { id: `dp_${payment.id}`, status, reason: 'general' };
    await tell('charge.dispute.created', payment, object);
  };
  /** The bank decides. An inquiry ends as `warning_closed`. */
  const decides = async (payment: Json, status: string) => {
    payment.dispute = status;
    await tell('charge.dispute.closed', payment, { id: `dp_${payment.id}`, status });
  };
  const dispute = async (payment: Json, end: string) => {
    await asks(payment, end === 'warning_closed' ? 'warning_needs_response' : undefined);
    await decides(payment, end);
  };
  const planOf = (payment: Json) => [...stripe.values()].find((o) => o.first === payment.id);
  /** Our id of the web checkout, as Stripe shows it on a payment or on its plan. */
  const checkoutOf = (payment: Json): string =>
    payment.metadata?.guest_checkout_id ?? planOf(payment)?.metadata.tgp_guest_checkout_id;

  /** Step 2 of the page: the other payment of a buyer who paid twice. */
  const secondPayment = (payment: Json) =>
    search(payment.email).find((o) => {
      if (o === payment || o.pack !== payment.pack) return false;
      const gone = ['succeeded', 'pending'].includes(o.refund);
      const over = o.status !== 'succeeded' || o.dispute || gone;
      if (
        over &&
        says(
          'Do not count a payment that failed, was refunded in full, has a refund in progress or has a dispute.',
        )
      )
        return false;
      return !(o.day < payment.day - DAY && says('from the day before this one or later.'));
    });

  /** The web checkout of the other payment, when the reader sees that it has an alert too. */
  const twinOf = (payment: Json, alerts: string[]) =>
    alerts.find((id) => id === checkoutOf(payment) && says(LINES.twin));

  interface Story {
    /** Is the cause gone when the reader looks. */
    gone?: () => boolean;
    /** The ids of the other alerts like this one. */
    alerts?: string[];
    /** The id is copied badly, once: into the first or into the second command. */
    typo?: 'status' | 'tries';
    /** The days on which engineering does not answer step 3. */
    silent?: number;
    /** What happens after the look at the payment, and after the first answer of step 3. */
    afterLook?: () => Promise<unknown>;
    afterAnswer?: () => Promise<unknown>;
    /** What happens while the reader waits for the cause to go, on the same day. */
    sameDay?: () => Promise<unknown>;
    /** What happens between the last answer and the command. */
    beforeTries?: () => Promise<unknown>;
    /** How a refund on its way ends. */
    ends?: string;
  }
  /** The person who got the alert. Gives back what was done, in this order. */
  const follow = async (alert: string, story: Story = {}): Promise<string[]> => {
    const { gone = () => !loginDown, alerts: others = [], ends = 'succeeded' } = story;
    const did: string[] = [];
    let { typo, silent = 0, afterLook, afterAnswer, sameDay } = story;
    let [step, id, evening, again] = [1, alert, false, false];
    /** What step 2 found, and what engineering said in step 3. */
    let other: Json | undefined;
    let [answer, news]: [string, string?] = ['not asked'];
    const copied = (row: string, into: Story['typo']) => {
      if (typo !== into) return row;
      typo = undefined;
      return row.slice(1);
    };
    const giveBack = async (payment: Json, which = 'refund') => {
      if (!says('**Give the money back.** Refund the payment in full in the Dashboard.'))
        return [...did, 'no word'];
      page(LINES.letter);
      await refund(payment);
      did.push(which);
      return did;
    };
    /** Engineering runs the first command and answers. */
    const status = async (row: string) => {
      page(
        '**For engineering: the status of the row.** This has no screen. Run it on the database',
      );
      page('of the live server, and tell the owner the status, word for word.');
      const now = await look(row);
      if (now === 'no such row') page('No row? Tell the owner that too.');
      return now;
    };
    // Only the page leads from one step to another. Whoever only goes round finds no end.
    for (let steps = 0; steps < 40; steps += 1) {
      const payment = paymentOf(search(id));

      if (step === 1) {
        page('One person does all the steps, in this order.');
        page('1. **Find the payment** with `web_checkout_id`, as above.');
        page('Now take the line that fits:');
        if ((payment.refund === 'succeeded' || payment.dispute === 'lost') && says(LINES.back)) {
          const plan = planOf(payment);
          if (plan && !paused.includes(plan.id) && says(LINES.cancel)) {
            ended.push(plan.id);
            did.push('ended the plan');
          }
          return [...did, 'nothing left'];
        }
        if (payment.refund === 'pending' && says(LINES.pending)) {
          await refundEnds(payment, ends);
          did.push('waited for the refund');
          continue;
        }
        if (['failed', 'canceled'].includes(payment.refund) && says(LINES.failed)) {
          if (payment.fails > 1 && says(LINES.failedTwice))
            return [...did, 'asked for another way'];
          page('The server makes no account from this payment any more. Look again every day');
          page('Look again every day until the money has arrived.');
          return giveBack(payment, 'refunded again');
        }
        if (payment.dispute === 'open' && says(LINES.bank)) return [...did, 'the dispute page'];
        page('**None of these:** go to step 2.');
        await afterLook?.();
        afterLook = undefined;
        step = 2;
      } else if (step === 2) {
        page('2. **Did the buyer pay twice?**');
        other = secondPayment(payment);
        if (other) page('**There is one:** the buyer paid twice.');
        else page('**There is none:** the buyer paid once. Go to step 3.');
        if (other) page('of the other `WEB_PAID_NO_ACCOUNT` alerts. Then go to step 3.');
        step = 3;
      } else if (step === 3) {
        // The one look at the row. After the five tries engineering brings the answer.
        if (!news && silent > 0) {
          if (!says(LINES.noAnswer)) return [...did, 'no word'];
          silent -= 1;
          did.push('no answer: wrote to the buyer');
          continue;
        }
        if (says(LINES.ask)) answer = news ?? (await status(copied(id, 'status')));
        news = undefined;
        const twin = other && twinOf(other, others);
        const second =
          twin && says('Do both payments have an alert? Send both ids.') ? await status(twin) : '';
        page('The answer is one word for each id. Do what stands beside it:');
        await afterAnswer?.();
        afterAnswer = undefined;
        if (answer === 'no such row' && says(LINES.noRow)) {
          did.push('copied it again');
        } else if (
          [answer, second].some((now) => now === 'paid' || now === RETRYABLE) &&
          says(LINES.tries)
        ) {
          await minutes(10);
          did.push('waited');
        } else if (answer === 'refunded') {
          page(LINES.refunded);
          step = 1;
        } else if (answer === 'disputed') {
          page(
            '`disputed`: the bank asked for the money, and the server makes no account from this',
          );
          const over = ['won', 'warning_closed'].includes(payment.dispute);
          if (over && says(LINES.won)) return giveBack(payment);
          page('Is it still open, or was it lost? Go back to step 1.');
          step = 1;
        } else {
          if ([answer, second].includes('converted')) page(LINES.converted);
          if ([answer, second].includes(TERMINAL)) page(LINES.stopped);
          step = 4;
        }
        if (step !== 4) continue;

        page('4. **Paid twice: give one back first,** as under "Give the money back" below.');
        page('below. Paid once? Go to step 5.');
        if (other && !twin && says(LINES.onlyThis)) return giveBack(payment, 'refund this one');
        if (
          other &&
          twin &&
          says('**Both have an alert:** keep one, and give the other one back.')
        ) {
          const made = [answer, second].map((now) => now === 'converted');
          const older = !says(LINES.older) || payment.day <= other.day;
          const byRow = made[0] !== made[1] && says('Keep the one that says `converted`.');
          const never = ['refunded', 'disputed'].includes(second) && says(LINES.neverKeep);
          const keepThis = byRow ? made[0] : older || never;
          const [stays, goes] = keepThis ? [payment, other] : [other, payment];
          await giveBack(goes, `refund the ${goes.day > stays.day ? 'newer' : 'older'} one`);
          if (!keepThis) [id, answer] = [twin, second];
          other = undefined;
          if (!says('Then do step 5 for the one you keep, and for that one alone.')) return did;
        }
        step = 5;
      } else {
        page(
          '5. **Paid once, or the payment you keep.** Take the first line that fits, and only that',
        );
        page('and only that one:');
        if (answer === 'converted' && says('**It says `converted`:** done. Do not refund it.'))
          return [...did, 'done'];
        if (!gone()) await sameDay?.();
        sameDay = undefined;
        if (!gone()) {
          if (!says(LINES.evening)) return [...did, 'no word'];
          if (evening) return giveBack(payment);
          evening = true;
          step = 3;
          continue;
        }
        if (!says(LINES.gone) || !says(LINES.fiveMore)) return [...did, 'no word'];
        if (!again && says(LINES.again)) {
          again = true;
          step = 2;
          continue;
        }
        page('**For engineering: five more tries.** Only when the owner asks for them:');
        const sent = copied(says(LINES.kept) ? id : alert, 'tries');
        await story.beforeTries?.();
        const moved = await setBack(sent);
        did.push(`put back: ${moved}`);
        if (!says(LINES.wait)) return giveBack(payment);
        if (!says(moved ? LINES.moved : LINES.notMoved)) return [...did, 'heard nothing'];
        if (moved) await minutes(10);
        news = await status(sent);
        if (news === 'converted' && says('`converted`: done, as in step 5.'))
          return [...did, 'done'];
        if (news === TERMINAL && says(LINES.failedAgain)) return giveBack(payment);
        if (!says('**Anything else:** do what step 3 says for it.')) return [...did, 'no word'];
        step = 3;
      }
    }
    return [...did, 'no end'];
  };

  /**
   * The person who got an alert of "A client paid twice", as far as it touches this part. `settled`: the
   * web checkouts whose refund stood for an earlier alert of that kind.
   */
  const settle = async (
    twice: Json,
    web: string[],
    settled = new Set<string>(),
  ): Promise<string[]> => {
    const purchase = (id: string) => prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
    const kept = await purchase(twice.purchase_id);
    const named =
      twice.paid_twice_kind === 'purchase'
        ? await purchase(twice.paid_twice_id)
        : await prisma.guestCheckout.findUniqueOrThrow({ where: { id: twice.paid_twice_id } });
    const two = [kept, named].map((row) => stripe.get(row.stripe_payment_intent_id!)!);
    // The ids of the two alerts can differ: then only the payments in Stripe tell whose checkout it is.
    const whose =
      'Its `web_checkout_id` stands under **Metadata** on that payment, as `guest_checkout_id`.';
    const seen = TWICE.includes(whose) ? two.map(checkoutOf) : [twice.paid_twice_id];
    const same = web.find((id) => seen.includes(id));
    const next = 'account", and not by this one. One refund settles both alerts.';
    const already = same && settled.has(same) && TWICE.includes(LINES.oneEach);
    if (
      same &&
      !already &&
      TWICE.includes('for one of these two payments?**') &&
      TWICE.includes(next)
    ) {
      settled.add(same);
      return follow(same, { alerts: web.filter((id) => id !== same) });
    }
    const goesOn = 'A refund made for the other alert is no reason to stop.';
    if (two.some((payment) => payment.refund) && !TWICE.includes(goesOn)) return ['stop'];
    await refund(two[1]);
    return ['refund the one it names'];
  };

  /** What the buyer has at the end. */
  const has = async (email: string) => {
    const account = await prisma.user.findFirst({ where: { email } });
    const bought = { client_user_id: account?.id ?? 'nobody', entitlement_active: true };
    return {
      account: account !== null,
      packages: await prisma.clientPurchase.count({ where: bought }),
      mails: mails.filter((mail) => mail.to === email).length,
      // The money back once: a refund that arrived, or a dispute that was lost.
      refunds: [...stripe.values()].filter(
        (o) => o.email === email && (o.refund === 'succeeded' || o.dispute === 'lost'),
      ).length,
    };
  };
  /** The plans of this buyer that take money next month and give nothing. */
  const charging = async (email: string) => {
    const open: string[] = [];
    for (const payment of search(email)) {
      const plan = planOf(payment);
      if (!plan || paused.includes(plan.id) || ended.includes(plan.id)) continue;
      const bought = { stripe_payment_intent_id: payment.id, entitlement_active: true };
      if ((await prisma.clientPurchase.count({ where: bought })) === 0) open.push(plan.id);
    }
    return open;
  };
  const ana = () => `ana-${randomUUID()}@example.com`;
  /** Paid while the login service is down, and the five tries are over. */
  const stranded = async (email: string, pack: Pack) => {
    loginDown = true;
    const payment = await pays(email, pack);
    await minutes(4);
    const row = await prisma.guestCheckout.findFirstOrThrow({
      where: { stripe_payment_intent_id: payment.id },
    });
    return { id: row.id, payment };
  };
  /** Stripe's notice gets through after the end, while the login service answers for a while. */
  const lateNotice = async (payment: Json) => {
    loginDown = false;
    await notice(payment.id);
    await minutes(1);
    loginDown = true;
  };
  /** The sweep of every 15 minutes, which looks for packages paid twice. */
  const sweep = () =>
    retryCloseOtherAttempts({ prisma, stripe: stub(api), logger: new Logger('sweep') }, new Date());
  /** A client of TGP, with a customer at Stripe from an earlier plan. */
  const client = async (email = ana(), coach_id = COACH) => {
    const id = randomUUID();
    logins.set(email, id);
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Ana Buyer', role: 'student', coach_id },
    });
    const { id: stripe_customer_id } = make('customer', 'cus', {});
    await prisma.connectCustomer.create({ data: { client_user_id: id, stripe_customer_id } });
    return email;
  };

  /** Kim's Stripe account is there, or not. */
  const connected = async (there: boolean) => {
    await prisma.connectAccount.deleteMany({ where: { coach_user_id: COACH } });
    if (!there) return;
    await prisma.connectAccount.create({
      data: {
        ...{ coach_user_id: COACH, stripe_account_id: `acct_${COACH}`, charges_enabled: true },
        ...{ payouts_enabled: true, details_submitted: true },
      },
    });
  };

  beforeAll(async () => {
    for (const level of ['error', 'warn', 'log'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const { to, html } = JSON.parse(String(init?.body));
      mails.push({ to: [to].flat()[0], html });
      return new Response('{}', { status: 200 });
    });
    await prisma.user.create({
      data: {
        ...{ id: COACH, supabase_id: COACH, email: `kim-${COACH}@example.com` },
        ...{ name: 'Kim Coach', role: 'coach' },
      },
    });
    const live = { published_at: new Date('2026-09-01'), share_link_enabled: true };
    const base = ({ id, token, cents }: Pack) => ({
      ...{ id, coach_id: COACH, amount_cents: cents, share_token: token, ...live },
    });
    await prisma.coachPackage.create({ data: { ...base(ONCE), name: 'Strength 12' } });
    await prisma.coachPackage.create({
      data: { ...base(MONTHLY), name: 'Monthly', billing_type: 'recurring', interval: 'month' },
    });
    await connected(true);
    const quiet = async () => undefined;
    const down = () => {
      if (loginDown) throw new Error('login service is down');
    };
    const admin = {
      createUser: async ({ email }: Json) => {
        asked.push(email);
        down();
        if (logins.has(email))
          return { data: { user: null }, error: { message: 'already registered' } };
        logins.set(email, randomUUID());
        return { data: { user: { id: logins.get(email), email } }, error: null };
      },
      listUsers: async () => {
        down();
        const users = [...logins].map(([email, id]) => ({ id, email }));
        return { data: { users }, error: null };
      },
      generateLink: async () => ({
        ...{ data: { properties: { action_link: 'https://a.example.com' } }, error: null },
      }),
    };
    const settings: Json = {
      ...{ CHECKOUT_RECOVERY_SECRET: randomBytes(32).toString('hex'), RESEND_API_KEY: 'x' },
      EMAIL_FROM_ADDRESS: 'tgp@example.com',
    };
    config = { get: (key: string) => settings[key] };
    const fees = {
      planFor: async () => ({ application_fee_cents: 198, head_coach_split_cents: 0 }),
    };
    const settled = { status: 'settled', ledger_entries: 0, transfers_enqueued: 0 };
    const settlements = { settleCharge: async () => settled, settlePurchase: async () => [] };
    const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
    // Reflect.construct keeps the partial doubles untyped without a cast.
    const checkout = Reflect.construct(CheckoutService, [prisma, api, packages, {}, fees, {}]);
    const splits = Reflect.construct(PurchaseSplitHandlerService, [
      ...[prisma, api, {}, {}, { findDueTransfers: async () => [] }, settlements],
    ]);
    const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    const inbox = {
      createNotification: async (n: Json) => {
        told.push(n.body);
        titles.push(n.payload?.title);
      },
    };
    // Production pauses a plan with an account that was refunded in full here (dunning).
    const pausing = {
      pauseAfterFullRefund: async (id: string) => {
        const plan = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
        paused.push(plan.stripe_subscription_id!);
      },
    };
    const refunds = Reflect.construct(RefundDisputeHandlerService, [
      ...[prisma, api, { findByPurchase: async () => [] }, {}, {}, inbox],
      ...[undefined, undefined, undefined, undefined, pausing],
    ]);
    const handler = Reflect.construct(CheckoutWebhookHandlerService, [
      ...[prisma, api, splits, undefined, refunds, fanout],
    ]);
    guests = Reflect.construct(GuestCheckoutService, [
      ...[prisma, api, { getClient: () => ({ auth: { admin } }) }, config, inbox, checkout, fees],
      ...[undefined, undefined, fanout],
    ]);
    job = new GuestCheckoutReconciliationService(prisma, guests);
    poll = Reflect.construct(LostWebhookReconcileService, [prisma, api, guests]);
    billing = Reflect.construct(BillingService, [
      ...[prisma, { capture: quiet, identify: quiet }, { write: quiet, list: async () => [] }],
      ...[undefined, handler, undefined, guests],
    ]);
  });
  beforeEach(() => {
    loginDown = false;
    for (const list of [told, titles, mails, paused, ended, asked]) list.length = 0;
  });
  afterAll(async () => {
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  it.each<[string, () => Promise<string>, Pack, string[]]>([
    ['paid once', async () => ana(), ONCE, ['payment']],
    ['a plan, a new buyer', async () => ana(), MONTHLY, ['customer', 'subscription']],
    ['a plan, a client of TGP before', client, MONTHLY, ['subscription']],
  ])('s1 what the search finds with the id: %s', async (_name, buyer, pack, kinds) => {
    const email = await buyer();
    const { id, payment } = await stranded(email, pack);
    expect(await alerts()).toEqual([
      {
        ...{ web_checkout_id: id, stopped_at: 'login_service' },
        runbook: 'docs/runbooks/money-alerts.md',
      },
    ]);
    page('It tried five times and stopped. TGP has the money.');
    const found = search(id);
    expect(found.map((o) => o.kind).sort()).toEqual(kinds);
    expect(paymentOf(found)).toBe(payment);
    // Where step 2 looks for the package and for the other alert.
    page('stands under **Metadata**, on the subscription for a plan.');
    const shown = found.find((o) => o.kind !== 'customer')!.metadata;
    expect(Object.values(shown)).toContain(pack.id);
    page(
      'stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it',
    );
    expect(shown[pack === ONCE ? 'guest_checkout_id' : 'tgp_guest_checkout_id']).toBe(id);
  });

  it.each(PACKS)('w1 the login service is back, %s: the account, no refund', async (_n, pack) => {
    const email = ana();
    const { id } = await stranded(email, pack);
    expect(await has(email)).toEqual(NOTHING);
    loginDown = false;
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toEqual(ACCOUNT);
    page('The buyer pays nothing now.');
    page('- `converted`: done, as in step 5.');
    // Pressed a second time it does nothing.
    expect(await setBack(id)).toBe(0);
  });

  it('w1b still down when the alert is read, back an hour later: the account, the same day', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    page(LINES.hourly);
    const sameDay = async () => void (loginDown = false);
    expect(await follow(id, { sameDay })).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it.each([
    ['the server has stopped', false, ['put back: 1', 'done']],
    ['the account is there after all', true, ['done']],
  ])('w1c engineering is silent for two days, and %s: no refund', async (_n, late, end) => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    if (late) await lateNotice(payment);
    loginDown = false;
    const wrote = 'no answer: wrote to the buyer';
    expect(await follow(id, { silent: 2 })).toEqual([wrote, wrote, ...end]);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it.each(PACKS)(
    'w2 it is still down, %s: the money, and no account any more',
    async (_n, pack) => {
      const email = ana();
      const { id, payment } = await stranded(email, pack);
      expect(await follow(id)).toEqual(['refund']);
      expect(await look(id)).toBe('refunded');
      page('The server tells the coach, and stops the charges of a plan.');
      expect(told).toEqual([`Refund processed: $${pack.cents / 100}.00 returned to client.`]);
      expect(paused).toHaveLength(pack === MONTHLY ? 1 : 0);
      expect(await charging(email)).toEqual([]);
      page('No account can come from this payment any more.');
      loginDown = false;
      await notice(payment.id);
      expect(await setBack(id)).toBe(0);
      await minutes(5);
      expect(await has(email)).toEqual(MONEY);
      // Read again another day.
      expect(await follow(id)).toEqual(['nothing left']);
    },
  );

  it('w2b put back too early: five more tries fail, nothing rings again, and the news leads to the refund', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    expect(await alerts()).toHaveLength(1);
    asked.length = 0;
    expect(await follow(id, { gone: () => true })).toEqual(['put back: 1', 'refund']);
    expect(asked).toEqual(Array(5).fill(email));
    page('One payment rings once for good: when the five new tries fail as well, no second alert');
    expect(await alerts()).toEqual([]);
    expect(await has(email)).toEqual(MONEY);
  });

  it.each(PACKS)(
    'w3 paid again, %s: one refund, of the payment without the account',
    async (_n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      await alerts();
      loginDown = false;
      const second = await pays(email, pack);
      await minutes(1);
      if (pack === ONCE) {
        expect(await alerts('ONE_TIME_PAID_TWICE')).toEqual([
          expect.objectContaining({ paid_twice_id: first.id, paid_twice_kind: 'web_checkout' }),
        ]);
        page('"A client paid twice" can name either of the two: one refund settles both alerts.');
        expect(TWICE).toContain(
          '**Is there also an alert `WEB_PAID_NO_ACCOUNT` for one of these two payments?** Its `web_checkout_id` stands under **Metadata** on that payment, as `guest_checkout_id`. Then go by the next part, "A client paid on the web and has no account", and not by this one.',
        );
      }
      expect(await follow(first.id)).toEqual(['refund this one']);
      expect([first.payment.refund, second.refund]).toEqual(['succeeded', undefined]);
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it.each([
    ['the web alert', 'the second payment'],
    ['the other alert', 'the second payment'],
    ['the web alert', 'this payment'],
    ['the other alert', 'this payment'],
  ])(
    'w3g two alerts for one buyer, %s is read first, and "A client paid twice" names %s: one refund, one package',
    async (read, names) => {
      const email = ana();
      const first = await stranded(email, ONCE);
      await alerts();
      if (names === 'this payment') loginDown = false;
      const second = await pays(email, ONCE);
      // This payment makes the account by a late notice, and the second one a minute later.
      if (names !== 'this payment') await lateNotice(first.payment);
      loginDown = false;
      await minutes(1);
      await sweep();
      const twice = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
      const named = names === 'this payment' ? first.id : checkoutOf(second);
      expect(twice).toMatchObject([{ paid_twice_id: named, paid_twice_kind: 'web_checkout' }]);
      const both = [() => follow(first.id), () => settle(twice[0], [first.id])];
      if (read === 'the other alert') both.reverse();
      const did = [await both[0](), await both[1]()];
      expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 1 });
      expect(did).toEqual([['refund this one'], ['nothing left']]);
    },
  );

  it.each<[number[], string]>([
    [[0, 1, 2], 'this payment'],
    [[1, 0, 2], 'this payment'],
    [[1, 2, 0], 'this payment'],
    [[0, 1, 2], 'any earlier one'],
  ])(
    'w3k three payments, one with this alert, all three made the account, the alerts are read in the order %j and keep %s: one stays, two go back',
    async (order, keep) => {
      const email = ana();
      const first = await stranded(email, ONCE);
      const others = [await pays(email, ONCE), await pays(email, ONCE)];
      await alerts();
      await lateNotice(first.payment);
      loginDown = false;
      await minutes(1);
      await sweep();
      const twice = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
      expect(twice.map((alert) => alert.paid_twice_id).sort()).toEqual(
        others.map(checkoutOf).sort(),
      );
      expect(await has(email)).toMatchObject({ packages: 3 });
      // The server names any earlier payment as the one to keep, in no fixed order.
      const { id } = await prisma.clientPurchase.findFirstOrThrow({
        where: { stripe_payment_intent_id: first.payment.id },
      });
      if (keep === 'this payment') for (const alert of twice) alert.purchase_id = id;
      const settled = new Set<string>();
      const read = [
        () => follow(first.id),
        ...twice.map((alert) => () => settle(alert, [first.id], settled)),
      ];
      for (const n of order) await read[n]();
      expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 2 });
    },
  );

  it.each(PACKS)(
    'w3h paid again while the owner waited for the service, %s: one refund, and one is kept',
    async (_n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      const sameDay = async () => {
        loginDown = false;
        await pays(email, pack);
        await minutes(1);
      };
      const did = await follow(first.id, { sameDay });
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
      expect(await charging(email)).toEqual([]);
      expect(did).toEqual(['refund this one']);
    },
  );

  it('w3i the buyer has another coach by now: the other payment is held, no alert comes, and it goes back too', async () => {
    const email = ana();
    const first = await stranded(email, ONCE);
    const second = await pays(email, ONCE);
    const lee = randomUUID();
    await prisma.user.create({
      data: {
        ...{ id: lee, supabase_id: lee, email: `lee-${lee}@example.com` },
        ...{ name: 'Lee Coach', role: 'coach' },
      },
    });
    await client(email, lee);
    await alerts();
    expect(await follow(first.id)).toEqual(['refund this one']);
    loginDown = false;
    await minutes(2);
    expect([await look(checkoutOf(second)), await alerts()]).toEqual([TERMINAL, []]);
    // Kim sold it, and Kim is told.
    expect(titles).toContain('Refund needed');
    if (says(LINES.otherCoach)) await refund(second);
    expect(await has(email)).toEqual({ ...NOTHING, account: true, refunds: 2 });
  });

  it.each([
    ['failed', 'older'],
    ['failed', 'newer'],
    ['canceled', 'newer'],
  ])(
    'w3j both have an alert and the refund of the older one %s, the %s one is read first: the newer one stays',
    async (ends, read) => {
      const email = ana();
      const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
      await refund(older.payment, 'pending');
      await refundEnds(older.payment, ends);
      loginDown = false;
      const [one, two] = read === 'older' ? [older, newer] : [newer, older];
      await follow(one.id, { alerts: [two.id] });
      await follow(two.id, { alerts: [one.id] });
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it('w3f paid again while it is still down: this one goes back, and the other one rings by itself', async () => {
    const email = ana();
    const first = await stranded(email, ONCE);
    const second = await pays(email, ONCE);
    expect(await alerts()).toMatchObject([{ web_checkout_id: first.id }]);
    expect(await follow(first.id)).toEqual(['refund this one']);
    page('If it cannot, an alert of its own comes.');
    await minutes(4);
    const id = checkoutOf(second);
    expect(await alerts()).toMatchObject([{ web_checkout_id: id }]);
    loginDown = false;
    expect(await follow(id, { alerts: [first.id] })).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
  });

  it.each(['older', 'newer'])(
    'w3b both payments have an alert, the %s one is read first: the older one makes the account, one refund',
    async (read) => {
      const email = ana();
      const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
      expect(await alerts()).toHaveLength(2);
      loginDown = false;
      const [one, two] = read === 'older' ? [older, newer] : [newer, older];
      const did = await follow(one.id, { alerts: [two.id] });
      expect(did).toEqual(['refund the newer one', 'put back: 1', 'done']);
      expect(await follow(newer.id, { alerts: [older.id] })).toEqual(['nothing left']);
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it.each(['older', 'newer'])(
    'w3c both have an alert and the newer one made the account, the %s one is read first: that one stays',
    async (read) => {
      const email = ana();
      const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
      await lateNotice(newer.payment);
      const [one, two] = read === 'older' ? [older, newer] : [newer, older];
      const did = await follow(one.id, { alerts: [two.id] });
      expect(did).toEqual(['refund the older one', 'done']);
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it('w3d both have an alert and both made the account: the older one stays, one refund', async () => {
    const email = ana();
    const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
    await lateNotice(older.payment);
    await lateNotice(newer.payment);
    expect(await has(email)).toMatchObject({ packages: 2 });
    const did = await follow(newer.id, { alerts: [older.id] });
    expect(did).toEqual(['refund the newer one', 'done']);
    expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 1 });
  });

  it.each([
    ['a sale of last month', { status: 'succeeded', day: Date.now() - 30 * DAY }],
    ['a payment that failed', { status: 'canceled' }],
    ['one that was refunded', { status: 'succeeded', refund: 'succeeded' }],
    ['one with a refund in progress', { status: 'succeeded', refund: 'pending' }],
    ['one with a dispute', { status: 'succeeded', dispute: 'open' }],
  ])('w3e %s for the same package does not count: paid once, the account', async (_n, over) => {
    const email = ana();
    make('payment', 'pi', { email, pack: ONCE, day: Date.now(), ...over });
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toMatchObject({ account: true, packages: 1 });
  });

  it('w4 a client of TGP bought a plan: the page shows that the account is there, and the plan is added to it', async () => {
    const email = await client();
    const { id } = await stranded(email, MONTHLY);
    page('For a plan, the search may find only the subscription and no customer.');
    page('was a client of TGP before: the account is there, and only this plan is missing.');
    expect(await has(email)).toEqual({ ...NOTHING, account: true });
    loginDown = false;
    page('The steps stay the same.');
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('w4b a client of TGP bought a plan, still down: the plan is refunded, and the account stays', async () => {
    const email = await client();
    const { id, payment } = await stranded(email, MONTHLY);
    expect(await follow(id)).toEqual(['refund']);
    expect(paused).toEqual([search(id).find((o) => o.first === payment.id)!.id]);
    expect(await has(email)).toEqual({ ...MONEY, account: true });
  });

  it.each(['before the alert is read', 'after the look at the payment'])(
    'w5 the bank asks %s: the dispute page, and no account can come any more',
    async (when) => {
      const email = ana();
      const { id, payment } = await stranded(email, ONCE);
      const before = when.startsWith('before');
      if (before) await asks(payment);
      loginDown = false;
      const did = await follow(id, before ? {} : { afterLook: () => asks(payment) });
      expect(did).toEqual(['the dispute page']);
      page('This payment may never have become a plan: section 3 there says what to do then.');
      expect(runbook('answer-a-dispute.md')).toMatch(
        /\n## 3\.[^#]*\n\*\*The payment never became a plan,\*\*/,
      );
      await notice(payment.id);
      expect([await look(id), await setBack(id)]).toEqual(['disputed', 0]);
      await minutes(5);
      expect(await has(email)).toEqual(NOTHING);
    },
  );

  const DECIDED: Array<[string, string]> = [
    ['won', 'won'],
    ['lost', 'lost'],
    ['an inquiry, closed', 'warning_closed'],
  ];
  it.each(
    DECIDED.flatMap(([name, end]) => PACKS.map(([n, pack]) => [name, n, end, pack] as const)),
  )(
    'w6 the bank decided, %s, %s: the buyer has the money, once, and pays nothing more',
    async (_name, _n, end, pack) => {
      const email = ana();
      const { id, payment } = await stranded(email, pack);
      await dispute(payment, end);
      loginDown = false;
      expect(await look(id)).toBe('disputed');
      page(
        'and the server makes no account from this payment any more. Is it still open, or was it',
      );
      const did = await follow(id);
      expect(await has(email)).toEqual(MONEY);
      expect(await charging(email)).toEqual([]);
      const plan = pack === MONTHLY ? ['ended the plan'] : [];
      expect(did).toEqual(end === 'lost' ? [...plan, 'nothing left'] : ['refund']);
    },
  );

  it.each([
    ['the alert', () => says(LINES.decided)],
    [
      'the dispute page',
      () =>
        DISPUTE_PAGE.split('## 6. ')[1].includes(
          'The buyer never got an account? Then go back to step 1 of [the alert](money-alerts.md#a-client-paid-on-the-web-and-has-no-account).',
        ),
    ],
  ])('w6b the bank decides months later, and %s leads back: the money', async (_n, leadsBack) => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    await asks(payment);
    loginDown = false;
    expect(await follow(id)).toEqual(['the dispute page']);
    await decides(payment, 'won');
    if (leadsBack()) expect(await follow(id)).toEqual(['refund']);
    expect(await has(email)).toEqual(MONEY);
  });

  it.each<[string, string, string[], Json]>([
    ['arrives', 'succeeded', ['waited for the refund', 'nothing left'], {}],
    ['fails', 'failed', ['waited for the refund', 'refunded again'], {}],
    ['is canceled', 'canceled', ['waited for the refund', 'refunded again'], {}],
  ])('b2 a refund in progress that %s: the money, never neither', async (_n, ends, did) => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    await refund(payment, 'pending');
    loginDown = false;
    expect(await follow(id, { ends })).toEqual(did);
    // The row says so from the first refund on, also when that one failed.
    expect([await look(id), await setBack(id)]).toEqual(['refunded', 0]);
    expect(await has(email)).toEqual(MONEY);
  });

  it('b2c the refund that the page led to fails days later: read again, refunded again', async () => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    expect(await follow(id)).toEqual(['refund']);
    await refundEnds(payment, 'failed');
    page('Look again every day until it has arrived.');
    loginDown = false;
    const comesBack = says('If it fails, go by step 1.');
    expect(comesBack ? await follow(id) : ['no word']).toEqual(['refunded again']);
    expect(await has(email)).toEqual(MONEY);
    // The second one fails too: a third press would only fail again.
    await refundEnds(payment, 'failed');
    expect(await follow(id)).toEqual(['asked for another way']);
  });

  it('b2b somebody refunded after the look at the payment: no second refund', async () => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    expect(await follow(id, { afterLook: () => refund(payment) })).toEqual(['nothing left']);
    expect(await has(email)).toEqual(MONEY);
  });

  it.each([
    ['paid once, before the alert is read', ONCE, false],
    ['a plan, before the alert is read', MONTHLY, false],
    ['paid once, after the first answer', ONCE, true],
  ])('b1 a late notice from Stripe makes the account, %s: no refund', async (_n, pack, after) => {
    const email = ana();
    loginDown = true;
    // Stripe's notice does not get through; the one-minute look at Stripe sees the payment.
    const payment = await pays(email, pack, { hears: false });
    const row = { stripe_payment_intent_id: payment.id };
    await prisma.guestCheckout.updateMany({
      where: row,
      data: { created_at: new Date(Date.now() - 120_000) },
    });
    await poll.runOnce();
    await minutes(4);
    const { id, status } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    expect([status, (await alerts()).length]).toEqual([TERMINAL, 1]);
    page('The server can still finish the sale by itself, when a notice from Stripe comes late.');
    page('So refund nothing before a step says so.');
    // The login service answers for a while, the notice gets through, and it is down again.
    const comes = () => lateNotice(payment);
    if (!after) await comes();
    expect(await follow(id, after ? { afterAnswer: comes } : {})).toEqual(['done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('b1b engineering put the row back and it worked, and nobody told the owner: no refund', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    expect(await setBack(id)).toBe(1);
    await minutes(3);
    loginDown = true;
    expect(await follow(id)).toEqual(['done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it.each(PACKS)(
    'b1c this payment made the account too, and the buyer paid twice, %s: this one goes back, the other one stays',
    async (_n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      loginDown = false;
      const second = await pays(email, pack);
      await lateNotice(first.payment);
      expect(await alerts('ONE_TIME_PAID_TWICE')).toHaveLength(pack === ONCE ? 1 : 0);
      expect([await look(first.id), await has(email)]).toMatchObject([
        'converted',
        { packages: 2 },
      ]);
      expect(await follow(first.id)).toEqual(['refund this one']);
      expect(second.refund).toBeUndefined();
      expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 1 });
      expect(await charging(email)).toEqual([]);
    },
  );

  it.each([RETRYABLE, 'paid'])(
    'b3 the row says %s, the server is trying: wait, and the account comes',
    async (status) => {
      const email = ana();
      const { id } = await stranded(email, ONCE);
      const created_at = new Date(Date.now() - 180_000);
      await prisma.guestCheckout.update({
        where: { id },
        data: { status, retry_count: 0, created_at },
      });
      loginDown = false;
      expect(await follow(id)).toEqual(['waited', 'done']);
      expect(await has(email)).toEqual(ACCOUNT);
    },
  );

  it.each<['status' | 'tries', string[]]>([
    ['status', ['copied it again', 'put back: 1', 'done']],
    ['tries', ['put back: 0', 'copied it again', 'put back: 1', 'done']],
  ])('b4 the id is copied badly into the command for the %s: the account', async (typo, did) => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    expect(await follow(id, { typo })).toEqual(did);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('b5 the row finished between the answer and the command: no row changes, and no refund', async () => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    const did = await follow(id, { gone: () => true, beforeTries: () => lateNotice(payment) });
    expect(did).toEqual(['put back: 0', 'done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it("c1 the coach's Stripe account stopped it: a new buyer gets the mail for an existing account", async () => {
    const email = ana();
    const payment = await pays(email, ONCE, { hears: false });
    await connected(false);
    await notice(payment.id);
    await minutes(4);
    await connected(true);
    const [{ web_checkout_id: id, stopped_at }] = await alerts();
    expect(stopped_at).toBe('coach_account');
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    const [mail] = mails.filter((m) => m.to === email);
    expect(mail.html).toContain('to your existing Growth Project account');
    expect(mail.html).not.toMatch(/Confirm my email|Forgot password/);
    page('The mail can speak of an existing account and name no password. Write to the buyer:');
    page('Write to the buyer: without a password, open the app and tap **Forgot password?**');
  });

  it('d1 two workers at the fifth try at the same moment: one alert, one mark', async () => {
    loginDown = true;
    const payment = await pays(ana(), ONCE);
    await minutes(3);
    const row = { stripe_payment_intent_id: payment.id };
    const { id, retry_count } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    expect([retry_count, await alerts()]).toEqual([4, []]);
    await Promise.all([1, 2].map(() => guests.reconcilePaidCheckout(id)));
    expect(await look(id)).toBe('conversion_failed_terminal');
    expect(await alerts()).toHaveLength(1);
    const mark = { purpose: 'web_paid_no_account', purchase_id: id };
    expect(await prisma.dripResolverMarker.count({ where: mark })).toBe(1);
    // A row that names an account is never set back.
    await prisma.guestCheckout.update({ where: { id }, data: { created_user_id: COACH } });
    expect(await setBack(id)).toBe(0);
  });
});
