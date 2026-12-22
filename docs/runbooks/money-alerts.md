# Money alerts: what to do

Five things about money need a person. Each arrives as a Sentry issue, one issue per case. The server never refunds a
client by itself.

## Read the issue

1. The tag `code` says which of the five it is. Go to that heading below.
2. The ids are under **Additional Data**. They are our own ids, not Stripe's, and hold nothing private. `runbook` names
   the page to follow.
3. To find a sale, paste its id into the search bar of TGP's Stripe Dashboard, in live mode. A `purchase_id` finds the
   transfer that paid the coach for that sale. A web checkout id finds the client's payment itself.

## A client paid twice

Code `ONE_TIME_PAID_TWICE`. The same client paid for the same one-time package on two phones, or in the app and on the
web, before the second payment could be closed. Both payments went through.

- `purchase_id`: the payment to keep.
- `paid_twice_id`: the payment to give back.
- `paid_twice_kind`: where that id is from. `purchase` is a sale in the app or on Stripe's checkout page. `web_checkout`
  is the web pay page.

What to do:

1. Open both payments and check that the client, the coach and the package are the same. Look for an earlier refund of
   the same payment, so that nothing is given back twice.
2. Refund the `paid_twice_id` payment in full. The coach can do it in the app: open the client, **Payments**, the later of
   the two payments, **Refund**. Or refund it in the Stripe Dashboard: the server reads that refund, ends the second
   purchase and takes back the coach's share of it.
3. Tell the client that the second payment is on its way back.

**The client keeps access.** One paid purchase is enough for it, and the refund ends only the second one. To check, open
the client's **Payments** in the app again. The kept plan reads "Paid once. Nothing more is charged." and the other one
"Refunded in full, so access to this plan has ended." If both read refunded, the wrong payment or both were given back:
tell engineering at once, with both ids.

## A refund still owes the head coach's share

Code `REFUND_TRANSFER_REVERSAL_REVIEW`. A client of a team was refunded, and for 23 hours the head coach's share could
not be taken back. The client has the money. `charge_refund_id` is the refund and `purchase_id` the sale.

Follow [refund-transfer-reversal-review.md](refund-transfer-reversal-review.md) within one business day. The client's
access does not change.

## A lost chargeback still owes the head coach's share

Code `DISPUTE_TRANSFER_REVERSAL_STUCK`. The bank gave a client the money back, and for 23 hours the head coach's share
could not be taken back. `charge_dispute_id` is the dispute and `purchase_id` the sale.

Do not reverse the transfer by hand: the server keeps trying. Send both ids to engineering. The steps are under "Lost
chargebacks" in [refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not
change.

## A transfer was reversed and nothing explains it

Code `TRANSFER_REVERSAL_UNATTRIBUTED`. Stripe took back part of a head coach's share, and no refund or chargeback of that
sale owes it. This is almost always a reversal made by hand in the Dashboard. `connect_transfer_id` is the transfer (its id
finds it in the Dashboard search) and `purchase_id` the sale.

Ask who made it and for which refund. Then follow "Stripe total above the recorded total" in
[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not change.

## The retry run itself failed

Code `REFUND_TRANSFER_REVERSAL_SWEEP_FAILED`. The run that takes back head-coach shares every 15 minutes stopped early.
No sale is named, because the run failed before or between sales. `error_class` says why: `stripe`, `database`,
`ledger_write_conflict` or `unknown`.

One event needs nothing: the next run starts again from the same list and sends no reversal twice. If the issue still
grows after an hour, look at [Stripe's status page](https://status.stripe.com) for `stripe`, and send the `error_class` and
the time to engineering for the others. No client loses access.
