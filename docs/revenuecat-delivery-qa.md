Goal: Verify that proposed RevenueCat webhook ordering produces the expected entitlement state with synthetic offline fixtures.

Authoritative source: Each fixture’s expected-entitlement snapshot defines the proposed behavior. Every check passes only when the resulting access state and owner match that snapshot.

- Duplicate renewal after expiry: Replaying the same renewal event after a newer expiry leaves access expired and grants no additional entitlement.
- Delayed expiry after renewal: An older expiry delivered after a newer renewal leaves access active through the renewed expiration date.
- Transfer: The transferred entitlement is active for the destination account and absent from the source account. Replaying the transfer leaves ownership unchanged.
- Restore: Restoring a valid purchase grants access to the account that owns the restored purchase. Repeating the restore leaves a single entitlement with the original validity period.
- Lifetime refund: Refunding the lifetime purchase revokes its entitlement. Replaying the refund or delivering the older purchase event afterward leaves access revoked.
