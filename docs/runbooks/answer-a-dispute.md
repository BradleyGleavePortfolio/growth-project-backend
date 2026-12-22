# Answer a dispute (for the TGP owner)

Clients pay on TGP's own Stripe account, so TGP answers the bank. The coach has no place in Stripe to do it.

## 1. How you learn of it

**Before the first live sale:** each Stripe login turns its own emails on. Sign in with the login that should get them,
open [Communication preferences](https://dashboard.stripe.com/settings/communication-preferences), turn on the email for
disputes, and check which inbox it reaches.

- Stripe emails each login that has that email on when a dispute opens, and shows it in the Dashboard. An inquiry may
  send no email. The server sends TGP no notice of its own.
- A proof email from a coach in the support inbox means: open Stripe now, even if Stripe sent nothing.
- The coach gets an alert in the app. It says TGP answers the bank and asks for proof at TGP's support address.

## 2. Find it in Stripe

1. Sign in to TGP's Stripe account, in live mode.
2. Open [Disputes](https://dashboard.stripe.com/disputes) and choose the one marked as needing a response.
   If it is not there, it may be an inquiry: look on the Transactions page.
3. Read the reason, what the client told the bank, and the exact date and time the answer is due. Banks usually give 7 to
   21 days.
4. If a coach's email does not name the client, ask for the client's name, the amount and the date. The coach sees them
   in the app under Money, in the disputed charges. Match them to the payment. A one-time sale
   on the web pay page shows no customer in Stripe, so match that one by amount, date and coach.
5. To learn who the coach is, open the payment. It is always made on behalf of the coach's connected account. The
   TGP coach id is also there, as `tgp_coach_user_id`: in the payment's metadata for a one-time sale in the app, in the
   subscription's metadata for a plan that repeats. A one-time sale on the web pay page has only the account.

If the payment never became a plan in the app, for example because the buyer already had another coach, there is
nothing to prove: accept the dispute.

## 3. Collect proof from the coach

If nothing has arrived after a day, write to the coach and name the client, because the alert does not. Ask for:

- the program built for the client, with dates
- session dates, the dates of check-ins (not what is in them), and messages that show the client used the coaching
- what the client agreed to at sign-up, and any refund or cancellation talk
- anything that answers the reason the bank gave

Send only what shows the sale and the coaching. Leave out health details and body photos.

## 4. Answer before the deadline

1. On the dispute, choose **Respond to dispute**, add the proof and check it. Stripe may offer Smart Disputes or a
   manual answer. A manual answer to a dispute can carry a fee, which comes back if you win.
2. Send it once, when it is complete. After it is sent it cannot be changed or added to.
3. No answer by the deadline loses the dispute, and the money is gone.
4. Answer an inquiry the same way. It has taken no money yet, and a quick answer can stop it becoming a dispute. If it
   does become one, send a new answer.
5. Stripe emails the result. The bank can take up to 3 months.

Choose **Accept dispute** only when the client should have the money back. It cannot be undone.

## 5. Do not reverse the coach's share by hand

The server moves the coach's share. A reversal made by hand in Stripe can put Stripe and TGP's books out of step.

- **When the bank takes the money:** this is usually as the dispute opens, not when it is lost. The server reads the
  dispute from Stripe and takes the coach's share back from that sale's own transfer, and the head coach's share on a
  team sale. What it cannot take back is held from that coach's next sale. An inquiry moves nothing.
- **Won:** the server pays the share back, less any fee Stripe kept, and releases the hold. Check on the sale
  that the share came back: the coach gets a "Dispute won" notice, and a share that had been taken back shows in Stripe
  as a new transfer to the coach. If it has not come back after one day, escalate to engineering. The server can miss it
  when Stripe returns the money after the dispute is closed. That gap is on the server and is fixed after launch.
- **Lost:** nothing more is taken. The coach is told it closed for the client.
- **A plan that repeats:** a dispute or an inquiry ends the client's access and pauses billing at once. A win does not
  bring it back. The coach's restart does.
- **An older team sale with no settlement record:** the head coach's share is reversed once, when the dispute is lost.
  See "Lost chargebacks" in [refund-transfer-reversal-review.md](refund-transfer-reversal-review.md).

If a step fails, the server flags the sale and tries again by itself. In the code: `applySettlementDispute` and
`applyDisputeTransferReversalOnce` in `src/checkout/refund-dispute-handler.service.ts`, and `applyAdjustments` in
`src/connect/fees/charge-settlement.service.ts`.
