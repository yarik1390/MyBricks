Goal: Verify that proposed RevenueCat webhook ordering produces the expected entitlement state with synthetic offline fixtures.

Authoritative source: Each fixture’s expected-entitlement snapshot defines the proposed behavior. Every check passes only when the resulting access state and owner match that snapshot.

- Duplicate renewal after expiry: Replaying the same renewal event after a newer expiry leaves access expired and grants no additional entitlement.
- Delayed expiry after renewal: An older expiry delivered after a newer renewal leaves access active through the renewed expiration date.
- Transfer: The transferred entitlement is active for the destination account and absent from the source account. Replaying the transfer leaves ownership unchanged.
- Restore: Restoring a valid purchase grants access to the account that owns the restored purchase. Repeating the restore leaves a single entitlement with the original validity period.
- Lifetime refund: Refunding the lifetime purchase revokes its entitlement. Replaying the refund or delivering the older purchase event afterward leaves access revoked.

## Rollout checks

Use a disposable D1 database and synthetic customer IDs. Run the Worker suites
for revenuecat-order.test.ts and routes.test.ts with the RevenueCat filter.

1. Deliver B → C before A → B. C must stay unpaid until an active purchase is established. Repeat with an expired purchase and an anonymous source.
2. Place two purchases for the same product on opposite sides of a transfer. Verify each receipt separately. Stop ledger updates, deliver a transfer, restore the ledger and send an unrelated webhook. Access should change immediately and ownership should catch up.
3. Seed paid preferences and historical purchase rows. Verify lifetime, refunded lifetime and another subscription on expiry. Historical subscription charges alone cannot establish access for a new recipient. Reconcile ambiguous histories against the store before enabling billing.
4. Verify the four rc_ tables and the account unlink trigger on an isolated database upgraded from main. Do not reuse a database built from an earlier draft. An account deletion must sever the subject mapping. Unclaimed mappings are pruned on incoming deliveries after 30 days.
5. Check contention and history size. The handler retries up to four projections. Connected histories over 2,000 event rows require reconciliation. A failed projection must return a retryable failure.
6. Verify real restore and anonymous-to-identified linking separately with a store tester. A transfer with no purchase evidence must not grant access by itself.
7. Test a late expiry with a newer event clock but an earlier paid-through date. Test two receipts for one product, a transaction-specific refund and a shortened paid period. Verify that only the matching purchase changes. Confirm transaction and original transaction identifiers on store fixtures.
8. Test a transfer from a buyer and an empty alias followed by a purchase and second transfer from the buyer. Check both receipt owners independently.
9. Reconcile all unknown pre-upgrade paid flags with the store before rollout. These flags prevent automatic revocation, never mint a grant and cannot transfer. Legacy receipt identifiers containing an account ID are replaced with opaque IDs in replay history. Reconcile their meter ownership separately.
10. Simulate meter INSERT failure separately from ownership UPDATE failure. Only ownership repairs are queued. Check missing charges against store totals before relying on the meter. Confirm deletion and retention policies for unseen delayed events and pseudonymous history.
