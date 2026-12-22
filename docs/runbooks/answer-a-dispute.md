# Answer a dispute (for the TGP owner)

Clients pay on TGP's own Stripe account, so TGP answers the bank. The coach has no place in Stripe to do it. Follow the
sections in order. An **inquiry** is a question from the bank before a dispute. It has taken no money yet.

## Before the first live sale

1. Sign in to Stripe with the login that should get the emails. Each login turns its own emails on.
2. Open [Communication preferences](https://dashboard.stripe.com/settings/communication-preferences) and turn on the
   email for disputes. Check which inbox it reaches.
3. An inquiry may send no email. Stripe has a ready Workflow that sends one: in
   [Stripe's guide](https://docs.stripe.com/disputes/how-disputes-work#inquiries), open "notify your team about dispute
   inquiries". Choose who gets the email, then publish it in live mode.

## 1. Look at the clock

With that email on, Stripe writes to you when a dispute opens. A proof email from a coach in the support inbox means the
same: open Stripe now, even if Stripe sent nothing. The server sends TGP no notice of its own.

1. Sign in to TGP's Stripe account, in live mode.
2. Open [Disputes](https://dashboard.stripe.com/disputes) and choose the one marked as needing a response.
   If it is not there, it may be an inquiry: look on the Transactions page.
3. Read the reason, what the client told the bank, and the exact date and time the answer is due. Banks usually give 7
   to 21 days. No answer by then loses the dispute, and the money is gone.

**Less than two days left:** wait for nobody. Do sections 2 and 3 now, and write to the coach at once. Send your answer
before the time runs out, even with no proof from the coach. Use what Stripe already shows: the sale, its date, and the
buyer's name and email.

## 2. Look for a refund

Accepting a dispute gives the client the money. If the payment was already refunded, the client is paid twice.

1. Open the payment and look for an earlier refund.
2. **All or part of it was already refunded:** do not accept. Go to section 5, and answer with the date and the amount
   of the refund as the proof.
3. **No refund, or one that failed or was canceled:** go on. Stripe allows no separate refund while a dispute is open.

## 3. Find the coach and the client

1. The payment is made on behalf of the coach's connected account. Open that account: the coach's email is on it. Write
   to that address, not to whoever sent the proof. If the payment names no connected account, go to section 7.
2. Find the client:
   - **A one-time sale on the web pay page:** the payment has the buyer's name and email. Match those first, then the
     amount, the date and the coach.
   - **A plan that repeats:** match by the client's name. The coach sees the disputed amount and the bank's deadline in
     the app under Money, Needs attention. The disputed charges there show the day the plan was bought instead.
   - **A one-time sale in the app:** the client is the customer on the payment. The coach sees the name, the amount and
     the date under Money, in the disputed charges.

## 4. Collect proof from the coach

The app has already asked the coach for proof, but it does not name the client. If a proof email names nobody, ask for
the client's name. If nothing has arrived after a day, write to the coach and name the client. Ask for:

- the program built for the client, with dates
- session dates, the dates of check-ins (not what is in them), and messages that show the client used the coaching
- what the client agreed to at sign-up, and any refund or cancellation talk
- anything that answers the reason the bank gave

Send only what shows the sale and the coaching. Leave out health details and body photos.

**The payment never became a plan,** for example because the buyer already had another coach. The coach can check in the
app: under Money, See all charges, no sale has that client's name or reads "Deleted user". There may also be a notice
titled "Refund needed". If the payment was not refunded, there is nothing to prove:

- **A dispute:** accept it. Not sure, and no time to ask? Do not accept. Answer.
- **An inquiry:** do not accept it. Refund the payment in full, and say so in your answer.

## 5. Answer the bank

1. On the dispute, choose **Respond to dispute**, add the proof and check it.
2. Stripe may offer two ways. A manual answer to a dispute can carry a fee, which comes back if you win. Smart Disputes
   has no such fee, but Stripe keeps a percentage of the amount if you win.
3. Send it once: when it is complete, or before the time runs out. After it is sent it cannot be changed or added to.
4. Answer an inquiry the same way, and soon: that can stop it becoming a dispute. If it does become one, send a new
   answer.
5. Stripe emails the result. The bank can take up to 3 months.

Choose **Accept dispute** only when the client should have the money back and nothing was refunded. It cannot be undone.
For an inquiry, refund the payment in full instead.

## 6. Afterwards: leave the coach's share to the server

Never reverse or send the coach's share by hand. The books can fall out of step, and the coach can be paid twice.

- **When the bank takes the money:** this is usually as the dispute opens, not when it is lost. The server takes the
  coach's share back from that sale's own transfer, and the head coach's share on a team sale. What it cannot take back
  is held from that coach's next sale. An inquiry moves nothing.
- **Won:** the server pays the share back, less any fee Stripe kept, and releases the hold. Look on the coach's account,
  not on the payment, for a new transfer that starts with "TGP coach payout reinstated after dispute". It is smaller, or
  not there, if the share was only held or the coach owes on another sale. If it is not there after one day, escalate to
  engineering: the server can miss it when Stripe returns the money after the dispute is closed. That gap is fixed after
  launch.
- **Lost:** nothing more is taken. The coach is told it closed for the client.
- **A plan that repeats:** a dispute or an inquiry ends the client's access and pauses billing at once. A win does not
  bring it back. The coach's restart does.

## 7. Rare cases

- **No connected account on the payment:** it is a coach's own purchase from TGP, such as AI credits. This page is not
  for it, and that it never became a plan is no reason to accept. The bank's deadline still counts: ask engineering what
  was delivered.
- **An older team sale with no settlement record:** the head coach's share is reversed once, when the dispute is lost.
  See "Lost chargebacks" in [refund-transfer-reversal-review.md](refund-transfer-reversal-review.md).
- **A step fails:** the server flags the sale and tries again by itself. In the code: `applySettlementDispute` and
  `applyDisputeTransferReversalOnce` in `src/checkout/refund-dispute-handler.service.ts`, and `applyAdjustments` in
  `src/connect/fees/charge-settlement.service.ts`.
