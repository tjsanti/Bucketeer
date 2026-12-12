# Reconcile has no locks, no adjustments and no history

A transaction is only ever cleared or uncleared; there is no third "reconciled" state that locks it. Reconciling an account compares its cleared balance with a bank balance the owner types in, and the owner closes the gap with real transactions: add the one they forgot, correct a wrong amount, or delete or refund a charge that was cancelled. A difference that isn't 0.00 never blocks anything, so a reconcile can stop halfway while a refund or a pending charge comes through. Nothing about a reconcile is kept except the account's last reconciled date, set only when Done is pressed at a difference of 0.00. Once an account matched the bank, the owner treats it as good and has no reason to look back.

The point of reconciling is to find the gaps between the register and the bank, not to make the numbers agree, so a plug figure would hide exactly what it is meant to find.

## Considered options

- **A YNAB-style flow (the earlier sketch in `docs/design.md`):** uncleared, cleared and reconciled rows; Finish disabled until the difference is 0.00; "Finish with adjustment" adding a plug transaction; finished rows locked behind a "Reconciled <date>" divider, with "Change anyway" to edit them. Rejected: the lock and the adjustment add a state and a category question without catching any more mistakes.
- **Keeping each reconcile as a record** (bank balance, date, adjustment): rejected. Nobody goes back to past reconciles.
- **Remembering the bank balance between visits:** rejected. When the owner comes back days later, the bank shows a new balance with new transactions, and they type that in instead.

## Consequences

- Changing a cleared transaction's amount, date or account, or deleting it, asks for confirmation in the app, because it changes the cleared balance. The CLI has no prompts and applies such changes directly.
- Unclearing or changing a cleared transaction leaves the last reconciled date alone; the account did match the bank on that date.
