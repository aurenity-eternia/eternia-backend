# Eternia backend

## BlackBox Razorpay checkout

Apply `migrations/20261216_blackbox_phonepe.sql` to the Supabase database before deploying the BlackBox checkout changes. The migration filename is retained from the initial integration; it creates the current Razorpay order fields along with the BlackBox INR pricing and referral tables.

Configure the backend with the same Razorpay keys used by the existing wallet top-up:

```text
RAZORPAY_KEY_ID=rzp_test_your_key_id
RAZORPAY_KEY_SECRET=your_test_key_secret
```

Use test keys from the Razorpay Dashboard while testing, then replace them with live keys when ready to accept real payments. Keep the secret only in the backend deployment environment; the frontend receives only the public key ID.
