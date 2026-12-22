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

Code `ONE_TIME_PAID_TWICE`. The same client paid for the same one-time package on two phones, or in the app and on the
web, before the second payment could be closed. Both payments went through.

- `purchase_id`: the payment to keep.
- `paid_twice_id`: the payment to give back.
- `paid_twice_kind`: where that id is from. `purchase` is a sale in the app or on Stripe's checkout page. `web_checkout`
  is the web pay page.

What to do:

1. Look at both payments. **Stop if either of the two is already refunded in full.** Nothing more is owed, and a second
   refund would end the client's access. If only a part of one was given back, refund the rest of that same one.
2. Compare the two amounts, then refund one payment in full.
   - **Both cost the same: either one may go back.** The coach can do it in the app: open the client, **Payments**, then
     **Refund** beside one of the two. The app shows the day of a payment and no time, so it cannot tell you which of the
     two is `paid_twice_id`.
   - **They differ, or you want to give back exactly `paid_twice_id`:** refund it in the Stripe Dashboard. The server reads
     that refund, ends that one purchase and takes back the coach's share of it.
3. Tell the client that one of the two payments is on its way back.

What the coach needs to know:

- **On a team, only the head coach can press Refund.** The coach who sold the package cannot.
- **The app says that the refund ends access.** The line reads "Refunding all of this payment ends (name)'s access to
  (package)." and the button "Refund (amount) and end access". Both are about that one purchase. The other one keeps the
  client in.
- **The refund costs the coach something.** Stripe's fee and TGP's 2% on the payment given back are held from the coach's
  next sale. That is the rule in force (OR-111-1).

**The client keeps access.** One paid purchase is enough for it, and a refund ends only its own purchase. To check, open
the client's **Payments** in the app again. The kept plan reads "Paid once. Nothing more is charged." and the other one
"Refunded in full, so access to this plan has ended." If both read refunded, both payments were given back: tell
engineering at once, with both ids.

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
