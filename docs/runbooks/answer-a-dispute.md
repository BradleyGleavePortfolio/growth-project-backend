# Answer a dispute (for the TGP owner)

Clients pay on TGP's own Stripe account, so TGP answers the bank. The coach has no place in Stripe to do it. Follow the
sections in order. An **inquiry** is a question from the bank before a dispute. It has taken no money yet.

## Before the first live sale

1. Sign in to Stripe with the login that should get the emails. Each login turns its own emails on.
2. Open [Communication preferences](https://dashboard.stripe.com/settings/communication-preferences) and turn on the
   email for disputes. Check which inbox it reaches.
3. An inquiry may send no email. Stripe has a ready Workflow that sends one: in [Stripe's
   guide](https://docs.stripe.com/disputes/how-disputes-work#inquiries), open "notify your team about dispute
   inquiries". Choose who gets the email, then publish it in live mode.
4. Do not sign up for Stripe's dispute prevention before engineering has proven its "prevented" events in test mode.

## 1. Look at the clock

With that email on, Stripe writes to you when a dispute opens. A proof email from a coach in the support inbox means the
same: open Stripe now, even if Stripe sent nothing. The server emails you about a dispute only when it is won.

1. In TGP's Stripe account, in live mode, open [Disputes](https://dashboard.stripe.com/disputes) and choose the one
   marked as needing a response. If it is not there, it may be an inquiry: look on the Transactions page.
2. Read the reason, what the client told the bank, and the exact date and time the answer is due. Banks usually give 7
   to 21 days. No answer by then loses the dispute, and the money is gone.

**Less than two days left:** wait for nobody. Do sections 2 and 3 now, and write to the coach at once. Answer before the
time runs out, even without proof. Use what Stripe shows: the sale, its date, the buyer's name and email, refunds.

## 2. Look for a refund

Accepting a dispute gives the client the money. If the payment was already refunded, the client is paid twice.

1. Open the payment and look for an earlier refund. One in progress counts too.
2. **All or part of it was already refunded:** do not accept. Note the date and the amount of the refund as the proof.
   Count against what the bank asks for, which can be more than this payment:
   - All of it: go to section 5.
   - Only a part: go on. The refund proves only that part. The coach's proof is for the rest, and one answer holds both.
3. **No refund, or one that failed or was canceled:** go on. Stripe allows no separate refund while a dispute is open.
4. Search Stripe for the client's email. It is on the payment or its customer. Look at the client's other payments too.
5. **Paid twice for one package?** TGP then has an alert, "one-time package paid twice". Without it, it can be a second
   sale or the next month of a plan: ask the coach in section 3 before you accept, and not to press Refund. See
   [A client paid twice](money-alerts.md#a-client-paid-twice). In short, one payment goes back, never both:
   - One was refunded, is being refunded or lost a dispute: do not accept, do not refund. Go on. It is proof too.
   - Both are disputed: accept one, never both. Go on, and answer the other.
   - None of these: the client is right. Accept the dispute, or refund an inquiry in full in the Dashboard and say so in
     your answer.

## 3. Find the coach and the client

1. The payment is made on behalf of the coach's connected account. Open that account: the coach's email is on it. Write
   to that address, not to whoever sent the proof. If the payment names no connected account, go to section 7.
2. Find the client:
   - **A one-time sale on the web pay page:** the payment has the buyer's name and email. Match those first, then the
     amount, the date and the coach.
   - **A plan that repeats:** match by the client's name. The coach sees the disputed amount and the bank's deadline in
     the app under Money, Needs attention.
   - **A one-time sale in the app:** the client is the customer on the payment.
3. Write to the coach now. Name the client, the amount and the day. Ask which sale it is, and for the proof below.

**The payment never became a plan,** for example because the buyer already had another coach. The coach can tell: under
Money, See all charges, Disputed, no row fits this payment, by name or by amount and day. The name can differ: a client
who had an account keeps the old one, and a deleted one reads "Deleted user". A plan that repeats shows the day it was
bought. There may also be a notice titled "Refund needed". If the payment was not refunded, there is nothing to prove:

- **A dispute:** accept it. Not sure, and no time to ask? Do not accept. Answer.
- **An inquiry:** do not accept it. Refund the payment in full in the Dashboard, and say so in your answer.
- **It repeats:** once you accept or refund, cancel its subscription in Stripe too, at once and with no refund.

## 4. Collect proof from the coach

The app has already asked the coach for proof, but it does not name the client. If a proof email names nobody, ask for
the client's name. If nothing has arrived after a day, write to the coach again. Ask for:

- the program built for the client, with dates
- session dates, the dates of check-ins (not what is in them), and messages that show the client used the coaching
- what the client agreed to at sign-up, any refund or cancellation talk, and anything that answers the bank's reason

## 5. Answer the bank

1. On the dispute, choose **Respond to dispute**, add the proof (section 4) and any refund, and check it. Send only what
   shows the sale and the coaching. Leave out health details and body photos.
2. Stripe may offer two ways. A manual answer to a dispute can carry a fee, which comes back if you win. Smart Disputes
   has no such fee, but Stripe keeps a percentage of the amount if you win.
3. Send it once: when it is complete, or before the time runs out. After it is sent it cannot be changed or added to.
4. Answer an inquiry the same way, and soon: that can stop it becoming a dispute. A dispute after it needs a new answer.
5. Stripe emails the result. The bank can take up to 3 months.

Choose **Accept dispute** only when the client should have the money back and nothing was refunded, not even a second
payment for the same package. It cannot be undone. For an inquiry, refund the payment in full in the Dashboard instead.

## 6. Afterwards: leave the coach's share to the server

Never reverse or send the coach's share by hand. The books can fall out of step, and the coach can be paid twice.

- **When the bank takes the money:** usually as the dispute opens. The server takes the coach's share back, and the head
  coach's share on a team sale. What it cannot take back is held from the next sale. An inquiry moves nothing.
- **Won:** the server pays the share back, less any fee Stripe kept, releases the hold, and emails you, up to four days
  later. Look on the coach's account, not on the payment, for a new transfer that starts with "TGP coach payout
  reinstated after dispute". Only when the email says "Still owed" does a person pay: see
  [A dispute was won](money-alerts.md#a-dispute-was-won).
- **Lost:** nothing more is taken. The coach is told it closed for the client. If a part was refunded before, Stripe can
  still give that part back: look there, and check the coach's share as after a win.
- **The client's access:** a dispute or an inquiry ends it. A win, or an inquiry closed in our favor, gives it back on a
  one-time sale. A plan that repeats needs the coach's restart. The buyer never got the account or the package? Then go
  back to step 1 of [the alert](money-alerts.md#a-client-paid-on-the-web-and-has-no-account).

## 7. A coach's own purchase

**No connected account on the payment:** it is a coach's own purchase from TGP, such as AI credits. This page is not for
it. That it never became a plan is no reason to accept. Ask engineering what was delivered, then do section 5 in time.
