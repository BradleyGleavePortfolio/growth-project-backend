# Money alerts: what to do

This page covers five alerts about money that need a person. Each arrives as a Sentry issue, one issue per case. The
server never refunds a client by itself.

**Two more are on another page.** `TRIAL_CONFLICT_CANCEL_FAILING` and `TRIAL_CONFLICT_SUPERSEDED` are about a second free
trial with the same coach. What to do is at the end of [stripe-setup.md](../stripe-setup.md), under "Runbook: free-trial
alerts". They arrive without the sale's id: ask engineering for it, with the code and the time of the alert. The server
log has it.

**Three of the five come only from older sales:** `REFUND_TRANSFER_REVERSAL_REVIEW`, `DISPUTE_TRANSFER_REVERSAL_STUCK` and
`TRANSFER_REVERSAL_UNATTRIBUTED`. They are about team sales where Stripe paid the coach out of the client's payment
itself, and renewals of plans sold that way. Today TGP sends each share as its own transfer, a refund takes that transfer
back, and what is still owed is held from the coach's next sale. So you may never see these three.

## Read the issue

1. The tag `code` says which alert it is. Go to that heading below.
2. The ids are under **Additional Data**. They are our own ids, not Stripe's, and hold nothing private. `runbook` names
   the page to follow.
3. To find a sale, paste its id into the search bar of TGP's Stripe Dashboard, in live mode.
   - A web checkout id finds the client's payment itself.
   - A `purchase_id` finds the transfer that sent the coach's share of that sale. Its description reads "TGP coach payout
     for charge" and an id. That id is the client's payment: paste it into the search to open it. On a team there can be a
     second transfer, "TGP head-coach split for purchase" and our id. That one is the head coach's share.

**The search finds no transfer.** The coach's share of that sale was not sent. The client's payment still went through.
Either the share waits, for Stripe's fee or for the coach's Stripe account, and the server keeps trying. Or there was
nothing to send: the whole share was held for an earlier refund or chargeback, or the payment was already given back.
Search again after 30 minutes. Still nothing: send the id to engineering and ask for the payment.

## A client paid twice

Code `ONE_TIME_PAID_TWICE`. A client paid twice for the same one-time package, on two phones or in the app and on the
web, before the second payment could be closed. Give back one payment, never both. One person does all the steps, and
nobody else refunds.

- `purchase_id`: the payment to keep.
- `paid_twice_id`: the payment to give back.
- `paid_twice_kind`: where that id is from. `purchase` is a sale in the app or on Stripe's checkout page. `web_checkout`
  is the web pay page.

1. Open both payments in the Stripe Dashboard. **Stop if either of the two is already refunded in full, has a refund
   in progress, or has a dispute.** The client is already getting one payment back, and a second one ends access. The
   app does not show a dispute: that payment reads "Paid once. Nothing more is charged." too, only without a Refund
   button. For a dispute or an inquiry, go to the end of this part. Both are refunded? Tell engineering at once.
2. Open the client's **Payments** in the app. **Stop if fewer than two payments of this package have a Refund button.**
   Press nothing and ask engineering. Not your client? In the Dashboard, a payment made in the app names the client, and
   its transfer names the coach's account. Ask that coach to look.
3. Look at both payments again just before you press. Then refund one in full:
   - **A part of one was already given back:** refund the rest of that same one. The app then says "Refunding the rest
     of this payment".
   - **One alert, and both cost the same: either one may go back.** In the app, press **Refund** beside one of the two.
     The app cannot tell you which one is `paid_twice_id`.
   - **They cost different amounts, or it is not your client:** refund `paid_twice_id` in the Dashboard.
   - **More than one alert with the same `purchase_id`:** do the steps for each alert. In the Dashboard, give back
     exactly each `paid_twice_id` and keep `purchase_id`.
4. Tell the client that one payment is on its way back.
5. Check both again, in the Dashboard too: in the app a payment with a dispute reads like a good one. The kept one reads
   "Paid once. Nothing more is charged." and the other one "Refunded in full, so access to this plan has ended." If both
   went back, tell engineering at once, with both ids.

What the coach needs to know:

- **On a team, only the head coach can press Refund.** The coach who sold the package cannot.
- **The app says that the refund ends access.** The button reads "Refund (amount) and end access". That is about the
  refunded purchase only. The other one keeps the client in.
- **The refund costs the coach something.** The share of that sale is taken back, and Stripe's fee and TGP's 2% on it
  are held from the next sale (OR-111-1). The coach gets a notice with the exact amounts.

**One of the two has a dispute.** The client is right: one payment was too many. Do not refund the other one.

- **Nothing was refunded yet:** open the dispute in the Dashboard and choose **Accept dispute**. It cannot be undone.
- **It is an inquiry, and nothing was refunded yet:** in the Dashboard, refund that payment in full, and nothing else.
  Then say so in your answer to the bank.
- **Money of either one was already refunded:** do not accept it and refund nothing. That refund is your proof: follow
  [answer-a-dispute.md](answer-a-dispute.md). If the other one was refunded in full, access is off until the bank agrees
  with you. Still off then? Tell engineering.

## A refund still owes the head coach's share

Code `REFUND_TRANSFER_REVERSAL_REVIEW`. A client of a team was refunded, and for 23 hours the head coach's share could
not be taken back. The client has the money. `charge_refund_id` is the refund and `purchase_id` the sale.

Send both ids to engineering, and ask for it to be done within one business day. The steps are in
[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md): two calls to the server that have no screen. The
client's access does not change.

## A lost chargeback still owes the head coach's share

Code `DISPUTE_TRANSFER_REVERSAL_STUCK`. The bank gave a client the money back, and for 23 hours the head coach's share
could not be taken back. `charge_dispute_id` is the dispute and `purchase_id` the sale.

Do not reverse the transfer by hand: the server keeps trying. Send both ids to engineering. The steps are under "Lost
chargebacks" in [refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not
change.

## A transfer was reversed and nothing explains it

Code `TRANSFER_REVERSAL_UNATTRIBUTED`. Stripe took back part of a head coach's share, and no refund or chargeback of that
sale owes it. This is almost always a reversal made by hand in the Dashboard. `purchase_id` is the sale, and finds the
transfer in the Dashboard search. `connect_transfer_id` is our own id of the transfer: the search may not find an old one
by it.

Ask who made it and for which refund. Then send the ids and the answer to engineering: the step that records it is a call
to the server that has no screen. It is under "Stripe total above the recorded total" in
[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not change.

## The retry run itself failed

Code `REFUND_TRANSFER_REVERSAL_SWEEP_FAILED`. The run that takes back head-coach shares every 15 minutes stopped early.
No sale is named, because the run failed before or between sales. `error_class` says why: `stripe`, `database`,
`ledger_write_conflict` or `unknown`.

One event needs nothing: the next run starts again from the same list and sends no reversal twice. If the issue still
grows after an hour, look at [Stripe's status page](https://status.stripe.com) for `stripe`, and send the `error_class` and
the time to engineering for the others. No client loses access.
