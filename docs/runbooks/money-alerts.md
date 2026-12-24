# Money alerts: what to do

This page covers six alerts about money that need a person. Each arrives as a Sentry issue, one issue per case. The
server never refunds a client by itself.

**Two more are on another page.** `TRIAL_CONFLICT_CANCEL_FAILING` and `TRIAL_CONFLICT_SUPERSEDED` are about a second free
trial with the same coach. What to do is at the end of [stripe-setup.md](../stripe-setup.md), under "Runbook: free-trial
alerts". They arrive without the sale's id: ask engineering for it, with the code and the time of the alert. The server
log has it.

**Three of the six come only from older sales,** so you may never see them: `REFUND_TRANSFER_REVERSAL_REVIEW`,
`DISPUTE_TRANSFER_REVERSAL_STUCK` and `TRANSFER_REVERSAL_UNATTRIBUTED`.

## Read the issue

1. The tag `code` says which alert it is. Go to that heading below.
2. The ids are under **Additional Data**. They are our own ids, not Stripe's, and hold nothing private. `runbook` names
   the page to follow.
3. To find a sale, paste its id into the search bar of TGP's Stripe Dashboard, in live mode.
   - A web checkout id finds the client's payment itself when the package is paid once. For a plan that renews it finds
     the subscription, and for a new buyer the customer too: open the payment from there.
   - A `purchase_id` finds the transfer that sent the coach's share of that sale. Its description reads "TGP coach payout
     for charge" and an id. That id is the client's payment: paste it into the search to open it. On a team there can be a
     second transfer, "TGP head-coach split for purchase" and our id. That one is the head coach's share.

**The search finds no transfer.** The coach's share of that sale was not sent. The client's payment still went through.
Either the share waits, for Stripe's fee or for the coach's Stripe account, and the server keeps trying. Or there was
nothing to send: the whole share was held for an earlier refund or chargeback, or the payment was already given back.
Search again after 30 minutes. Still nothing: send the id to engineering and ask for the payment.

## A client paid twice

Code `ONE_TIME_PAID_TWICE`. A client paid twice for the same one-time package. Give back one payment, never both. One
person does all the steps, and nobody else refunds.

- `purchase_id`: the payment to keep.
- `paid_twice_id`: the payment to give back.
- `paid_twice_kind`: `purchase` is a sale in the app or on Stripe's checkout page, `web_checkout` is the web pay page.

**Is there also an alert `WEB_PAID_NO_ACCOUNT` with the id of `paid_twice_id`?** Go by the next part, "A client paid on
the web and has no account", and not by this one. One refund settles both alerts.

1. Open both payments in the Stripe Dashboard, as above. **Stop if either of the two is already refunded in full, has a
   refund in progress, or has a dispute.** A second one back ends access.
   - **Refunded in full:** press nothing more, unless it was refunded for another alert (step 3, last line).
   - **A refund in progress:** it can take days, and it can fail. Press nothing more, and look again until it has
     arrived. If it failed, it does not count: start again at step 1.
   - **A dispute or an inquiry:** go to the end of this part.
   - **Both refunded or in progress, or access off with no dispute:** tell engineering at once, with both ids.
2. Open the client's **Payments** in the app. **Stop if fewer than two payments of this package have a Refund button.**
   Press nothing and ask engineering. On a team, only the head coach can press Refund. Not your client? In the
   Dashboard, an app payment names the client, and its transfer the coach's account. Ask that coach, or on a team the
   head coach, to look and not to press Refund. A web payment has the buyer's name and email.
3. Look at both payments again just before you press. Then refund one in full:
   - **A part of one was already given back:** refund the rest of that same one. The app says "Refunding the rest".
   - **One alert, and both cost the same: either one may go back.** In the app, press **Refund** beside one of the two.
     The button says "and end access". That is about this purchase only: the other one keeps the client in.
   - **They cost different amounts, or it is not your client:** refund `paid_twice_id` in the Dashboard.
   - **More than one alert for this client and package, whatever `purchase_id` they carry:** one refund for each alert:
     one payment always stays. In the Dashboard, give back exactly each `paid_twice_id`. A refund made for the other
     alert is no reason to stop.
4. Tell the client that one payment is on its way back. Check both again, in the Dashboard too. The kept one reads "Paid
   once. Nothing more is charged." and the other one "Refunded in full, so access to this plan has ended." While it says
   "refund in progress", go by step 1. The client's **Payments** page does not show a dispute; the coach's Money page
   and Needs attention do. Both went back, and neither one for another alert? Tell engineering at once.

**Where access shows.** The coach opens **Packages**, the package, then **View subscribers**. Access is on while one of
the client's lines there says "Paid" and "Access active". A line that says "Status: disputed" gives no access until the
dispute is won or the inquiry is closed in our favor, also when "Access active" stands beside it.

**One of the two has a dispute.** An inquiry counts too: that is a question from the bank, before any money is taken.
One goes back, never both. Take the first line that fits:

- **You already won the dispute:** it is over and does not count. No other reason to stop in step 1? Go on with step 2.
- **Either one was refunded, or its refund is in progress:** do not accept it and refund nothing. That refund is part of
  your proof. [Answer the bank](answer-a-dispute.md#5-answer-the-bank) once, with the coach's proof too (section 4
  there). Access can be off until the bank agrees. Still off then, or the bank did not agree? Tell engineering.
- **Both have one, or one was lost before:** accept only one of them, ever, and answer the other one. A lost one counts
  as accepted: nothing more goes back. Of two inquiries, refund only one. While the bank looks at the other one, access
  is off, as in the line above. Both lost? Tell engineering at once.
- **An inquiry, no refund of either one, not even in progress, and no dispute on the other one:** in the Dashboard,
  refund that payment in full, and nothing else. Say so in your answer to the bank. Access still off? Tell engineering.
- **A dispute, no refund of either one, not even in progress, and no dispute on the other one:** open it in Stripe and
  choose **Accept dispute**. It cannot be undone. Do not refund the other one. Access still off? Tell engineering.

## A client paid on the web and has no account

Code `WEB_PAID_NO_ACCOUNT`. Somebody paid on a coach's web pay page, and the server could not finish the sale. It tried
five times and stopped for good. TGP has the money. The buyer has no account, or an account without this purchase, and
got no mail. The coach was not told. Within a day the buyer gets the account or the money back, never both and never
neither. One person does all the steps.

- `web_checkout_id`: the web checkout of this payment.
- `stopped_at`: what did not answer. `login_service` is the sign-in service, `coach_account` the coach's Stripe account
  and `database` the server's own database. `unknown` is anything else.

1. Find the payment with `web_checkout_id`, as above. It has the buyer's name, email and phone. **Stop if it is already
   refunded in full, has a refund in progress, or has a dispute.**
   - **Refunded in full:** nothing is left to do.
   - **A refund in progress:** press nothing more, and look again until it has arrived. If it failed, refund
     it again: the server makes no account from this payment any more.
   - **A dispute or an inquiry:** take neither of the two ways below. Go by
     [Find the coach and the client](answer-a-dispute.md#3-find-the-coach-and-the-client), under "The payment never
     became a plan".
2. **Is there an account already?** Yes, if it is a plan and the search finds only its subscription, no customer. That
   buyer was a client of TGP before, and only this plan is missing. In every other case the search does not tell: ask
   the coach if the buyer is a client already. The next steps are the same for both.
3. **Did the buyer pay twice?** Paste the buyer's email into the search. Look for another payment for the same package,
   from the same day or later, that went through and was not refunded. The id of the package stands under **Metadata**,
   on the subscription for a plan.
   - **There is one, and it has no alert like this one:** the buyer has the package from it. Refund the payment of this
     alert, as in step 4, and never the other one. "A client paid twice" can name this same payment as its
     `paid_twice_id`: one refund settles both alerts.
   - **There is one, and it has an alert like this one too:** refund one of the two, and go on with the other one.
4. Take one of the two ways, never both:
   - **The cause is gone: give the account.** For `login_service`, look at
     [Supabase's status page](https://status.supabase.com). For the others, ask engineering. Then send `web_checkout_id`
     to engineering and ask for five more tries. The server makes the account, or adds the purchase to the one that is
     there, and sends the welcome mail. The buyer pays nothing more. Do not refund while the server tries.
   - **The cause is still there at the end of the day, or the buyer paid twice: give the money back.** First ask
     engineering for the status of the row, with the second command below. `converted`: this payment made the account in
     the meantime. Refund it only if the buyer paid twice. `conversion_failed_retryable` or `paid`: the server tries, so
     wait. In every other case: Refund the payment in full in the Dashboard. The server tells the coach, and stops the charges of a plan. No account can come
     from this payment any more. Write to the buyer, at the email on the payment, that the money is on its way back.

**Five more tries, for engineering.** This has no screen. Run it on the database of the live server:

```sql
UPDATE "GuestCheckout" SET status = 'conversion_failed_retryable', retry_count = 0
WHERE id = '<web_checkout_id>' AND status = 'conversion_failed_terminal' AND created_user_id IS NULL;
```

One row changed: the server tries again within two minutes. No row changed: it was refunded, disputed or finished in the
meantime, so stop. **Look at the row again about ten minutes later.** One payment rings once for good: when the five new
tries fail as well, no second alert comes.

```sql
SELECT status, last_error FROM "GuestCheckout" WHERE id = '<web_checkout_id>';
```

- `converted`: the buyer has the package and the mail. Done.
- `conversion_failed_terminal`: the five new tries failed as well. Give the money back.
- `conversion_failed_retryable` or `paid`: the server still tries. Look again five minutes later.

## A refund still owes the head coach's share

Code `REFUND_TRANSFER_REVERSAL_REVIEW`. A client of a team was refunded, and for 23 hours the head coach's share could
not be taken back. The client has the money. `charge_refund_id` is the refund and `purchase_id` the sale.

Send both ids to engineering, and ask for it to be done within one business day. The steps are in
[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md): two calls to the server that have no screen. The
client's access does not change.

## A lost chargeback still owes the head coach's share

Code `DISPUTE_TRANSFER_REVERSAL_STUCK`. The bank gave a client the money back, and for 23 hours the head coach's share
could not be taken back. `charge_dispute_id` is the dispute and `purchase_id` the sale.

Do not reverse the transfer by hand. The server keeps trying, unless Stripe refused it once: then it does not send it
again. Send both ids to engineering. The steps are under "Lost chargebacks" in
[refund-transfer-reversal-review.md](refund-transfer-reversal-review.md). The client's access does not change.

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

## A dispute was won

This is an email, not a Sentry issue: "A dispute was won". It comes once for each dispute that the bank decides for the
coach: at the win, or with a daily check at 11:00 UTC when the answer needs longer, four days later at most. A lost dispute
and an inquiry send none. It names the coach, with our coach id, the amount and the day of the payment. Take the line that
fits what it says under "What happens by itself":

- **Nothing was taken:** do nothing. Stripe can keep its dispute fee; that is not paid back.
- **The share goes back:** do nothing. To see it, do steps 1 and 2. The transfer is smaller than the share, or missing,
  if the share was only held, or if the coach owed on another sale. Missing after one day and none of these? Tell
  engineering.
- **Still owed:** a person has to pay. Do all the steps, in this order.
- **The server cannot tell:** do steps 1 and 2. If the transfer is not there, send the email to engineering and ask how
  much is owed. Pay nothing before that.

1. Sign in to TGP's Stripe account, in live mode. Open
   [Connected accounts](https://dashboard.stripe.com/connect/accounts) and search for the coach's name. Nothing, or not
   sure that it is the right one? Stripe can have another name: search for the coach id from the email. Open the account.
2. Look for a transfer from after the dispute closed with the text "TGP coach payout reinstated after dispute", the
   purchase id from the email behind it, and the amount from the email's step 1 or less. Another id is another sale. One
   transfer counts for one dispute only: a plan that repeats has the same id every month. No id in the email, or no
   email? Go by the day. **It is there:** the coach is paid. Stop.
3. Open [Disputes](https://dashboard.stripe.com/disputes) and choose the won one with the amount from the email. Check
   there, or in the list on the Balances page (step 4), that Stripe gave this money back to TGP. Not back yet? Stop, and
   start again at step 1 the next day. Not sure? Ask Stripe's support before you pay.
4. Open [Balances](https://dashboard.stripe.com/balance), then the **Transfers** tab, and click **New**. Choose the
   coach's account and send exactly the amount that is still owed, once. The login needs the Administrator role. The
   amount can be higher than the coach's share of the sale: it also makes up for what the server took, or will still
   take, from later sales. **Stripe refuses it?** Then nothing was sent, and you can try again:
   - **TGP's balance is too low:** on the same page, click **Add to balance**, then **Payments balance**. It can take
     some days to arrive. Then start again at step 1.
   - **The account cannot take transfers:** ask the coach to finish **Get paid** in the app. Then start again at step 1.
   - **Another reason, or the email says "Deleted user":** send the email to engineering, with the reason Stripe gives.
5. On the same day, send the email to engineering, with what you paid and when. They write it in the books, so that the
   server does not pay it a second time.

**The email names the head coach?** That happens on a team. Do the steps for the head coach's account too.

**Neither the name nor the coach id finds an account?** Then there is none to pay to. Ask the coach to finish **Get
paid** in the app, and start again at step 1. The email says "Deleted user"? Send it to engineering instead.

**No email, but Stripe says won?** Wait, four days at most: a check each day at 11:00 UTC sends what did not go out, and
it waits while a transfer to the coach is still on its way. Still none? Do steps 1 and 2, and tell engineering. The
address is in the server setting `OWNER_ALERT_EMAIL`.
