# Reactlyve signup consent and token rotation

This uses Reactlyve's existing AcceptThis installation
`3b7e89a8-3c94-4bbd-a228-fb6d2475bdfb` for `reactlyve.com`. The API runs on
`api.reactlyve.com`. Keep the existing Google OAuth, cookie banner, policy
versions and mandatory agreement settings in place.

## Deploy the backend first

1. As the AcceptThis site owner, open **Consent database**. Verify the apex
   domain and leave its DNS TXT record in place. Publish the main privacy
   notice, configure the email marketing and/or product update labels, choose
   a review interval, enable new choices and save. Check **Connect a signup form**
   for the installation above. Both verification and renewal need a live form.
2. In **Server integration**, issue a **signup** token. Copy it directly into
   the backend's private Render configuration. Record the dashboard's **Active
   until** timestamp in UTC. Keep automatic rotation off until the route is ready.
   Report tokens have a separate scope and cannot be used here.
3. In the Render **backend web service → Environment**, set the values below.
   Use the same separate encryption key and the same durable PostgreSQL database
   for every production replica. Generate the key in a secure secret manager
   and back it up separately from PostgreSQL. Do not use a shared frontend
   environment group, Vite variables, source control, command history or build logs.

| Backend variable | Value and lifetime |
| --- | --- |
| `ACCEPTTHIS_TOKEN_ENCRYPTION_KEY` | Required. Standard padded base64 of 32 cryptographically random bytes, dedicated to this store. Keep this stable across deploys. |
| `ACCEPTTHIS_SIGNUP_TOKEN` | Temporary. The initial 64-character secret from Server integration. Also used for manual recovery. |
| `ACCEPTTHIS_SIGNUP_TOKEN_EXPIRES_AT` | Temporary. Actual expiry of that token as UTC `YYYY-MM-DDTHH:mm:00Z` or 13-digit epoch milliseconds. Use the expiry, not the renewal date. |
| `ACCEPTTHIS_ROTATION_PUBLIC_JWK` | Required for automatic delivery. Pin the site's public P-256 JWK as a single JSON object from AcceptThis. Leave unset until available. No private key or JWKS wrapper. |
| `FRONTEND_URL`, `NODE_ENV` | Retain `https://reactlyve.com` and `production`. |
| `ACCEPTTHIS_SIGNUP_POLICIES` | Verify `terms,acceptable` for production. An absent or incomplete list pauses new accounts and protected actions. Only explicit development and test modes support the older unset or Terms-only options. |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD` | Existing private PostgreSQL connection. Retain existing Google, JWT and other application settings. |

4. Save the backend settings and deploy the upgraded code. Build with
   `npm ci --include=dev && npm run build`, start with `npm start` from
   the repository root. **Save only** takes effect at the next deploy.
   Startup already runs the following idempotent migrations after
   `202612252200_signup_agreements.sql` and before listening. If a DBA prepares
   the schema first, apply the same files in this order with the application's
   database owner. Keep the migrations directory available at runtime.

   - `migrations/202612281100_signup_consent.sql` adds nullable Google evidence
     and the displayed form to pending attempts. Existing pending rows have
     no proof of ownership. No user or policy receipt backfill is needed.
   - `migrations/202612281200_acceptthis_tokens.sql` creates
     `acceptthis_signup_tokens` and `acceptthis_signup_rotations`.
     Restrict database access to the backend and authorised administrators.
     The application needs CREATE/ALTER for startup migrations and ordinary
     read/write privileges. Keep backups protected.

5. Check for `AcceptThis signup token verified and installed.` on initial
   bootstrap. The service checks the token with a private GET before writing
   encrypted credentials. Check state without retrieving credentials with
   the query below. Remove the two temporary settings and apply the change
   after a successful seed. Keep the encryption key. Restarts read the
   installed token. A failed seed leaves existing credentials in place.

```sql
SELECT site, active IS NOT NULL AS installed,
       to_timestamp(active_expires / 1000.0) AS expires_at,
       to_timestamp(previous_until / 1000.0) AS recovery_until,
       to_timestamp(last_stamp / 1000.0) AS last_staged_at
FROM acceptthis_signup_tokens
WHERE site = '3b7e89a8-3c94-4bbd-a228-fb6d2475bdfb';
```

The backend can be deployed without any new credentials. The receiver stays
closed and new clients hide the optional form until a valid token is installed.
Old frontend bundles can still request their one-time browser confirmation
handoff. A request containing `preferences` always suppresses that handoff.

## Deploy the frontend and enable rotation

1. Deploy the matching frontend as an always-on Render **Web Service**
   with the apex `reactlyve.com` as the primary custom domain. Keep
   `https://api.reactlyve.com/api` as the browser API base. Build with
   `npm ci --include=dev --legacy-peer-deps && npm run build` and use `npm start`.
   Keep both services awake. See the frontend's `docs/acceptthis-routing.md`
   for migration from static hosting and checks. Exclude the exact route from
   redirects, SPA rewrites, challenges, caching, body transforms, logging
   and session middleware on any additional CDN or proxy. Redact request
   bodies, cookies, signature and authorization headers from tracing and errors.
2. Check that an unsigned request to the exact HTTPS URL returns an empty
   401 with no redirect or HTML. This checks the frontend route only. Once
   the public key is pinned, run the invalid-signature test in the frontend
   routing guide as well to verify both hops. Neither test needs a secret.

```sh
curl -i -X POST -H 'Content-Type: application/json' --data '{}' https://reactlyve.com/.well-known/acceptthis/tokens
```

3. In AcceptThis **Server integration**, use **Enable automatic rotation**
   with the verified owner sign-in address. Pin the public JWK in the backend
   variable above as soon as it is displayed and use **Save and deploy**.
   If the JWK is already available, pin it before enabling. Until configured,
   the backend rejects signed deliveries. Check the route again.
4. Select **Rotate now** once. Verify a successful replacement in **Token
   history**, a changed expiry and recovery deadline in PostgreSQL, and a
   working form on a fresh pending Google signup. The frontend relays the
   exact body to the fixed HTTPS API address. The API verifies the ECDSA
   signature over those bytes before JSON parsing, stages a unique rotation
   with a strictly newer timestamp, probes the candidate with an authenticated
   GET, promotes only the latest candidate and returns 204. The whole public
   round trip must complete within 12 seconds.

## Verify signup

- Verify Terms of Use and Acceptable Use Policy in the main English edition.
  Check that **Create account** offers two independent empty boxes. Google
  sign-in alone records no agreement. After Google, only outstanding or
  changed versions and linking modes need another decision. Cancelled attempts
  and returning sign-ins must discard the pre-Google choices.
- On a fresh Google signup the configured email choices start unchecked.
  Email marketing, product updates and [personalised reminders](engagement-email.md)
  are independent. With none selected, there is no marketing submission. Cancellation,
  policy review and returning sign-in never submit new marketing choices.
- Passport gets Google UserInfo directly. Only a matching, verified Gmail
  address or a verified account with a Google-hosted domain qualifies.
  The backend binds the evidence to the pending challenge. Pending data
  expires in ten minutes and successful account creation consumes it once.
  No Google OAuth tokens, private credentials or verification flags go to the UI.
- After an explicit opt-in and committed signup, check **Consent database**
  for the first receipt with source `signup · site verified email`. For a
  non-authoritative address verify that the inbox link must be confirmed
  within 15 minutes. A 202 only requests the email. The public confirmation
  route shares mail limits across the backend's outgoing IP.
- A conflict, withdrawal, stale form or changed privacy notice cannot override
  a retained decision. Review existing choices through the preference centre.
  On uncertain delivery check AcceptThis before taking any action. Never
  resubmit with newer versions or assume the customer is subscribed.
  Optional marketing failure leaves the new account and session intact.
  Mandatory policy checks and their receipts retain their existing behaviour.

## Operation and recovery

AcceptThis schedules renewal after **75 days**, with hard expiry at **90 days**.
No Render cron or regular deploy is needed. All instances read the active
AES-256-GCM encrypted credential from PostgreSQL for each operation.
The previous credential can be used for at most 24 hours, capped by its
original expiry. Expired candidates and credentials are cleaned up while
the replay IDs and timestamp watermark survive expiry, recovery and restarts.

- A failed probe leaves the active credential unchanged. Check owner alerts,
  DNS, the live form, the signing pin, service availability and Token history.
  AcceptThis retries after one hour with increasing delays up to 24 hours.
  Authenticated signup calls, including rotation probes, share 600 requests
  per site per hour. Avoid repeated manual probes.
- If the acknowledgement is lost, a 401 can trigger one attempt with the
  previous token. Successful fallback restores it conditionally after
  rejection of the new credential. A delayed check also detects lost
  acknowledgements without waiting for a customer. No automatic retry follows
  an ambiguous consent POST.
- For manual replacement, choose **Replace manually**, install the two
  temporary variables with the **replacement** expiry, and redeploy before
  the displayed verification deadline. Confirm successful installation and
  remove the temporary variables again. After hard expiry issue a fresh
  signup token. An older or equal bootstrap expiry cannot roll the store back.
  A missing encryption key must be restored from the separate secret backup.
- To stop deliveries, use **Disable rotation** in AcceptThis. If compromise
  is suspected, revoke the signup token, issue a fresh credential and repeat
  activation. Revocation also clears rotation settings. To roll back code,
  disable deliveries before removing the receiver, roll back the frontend
  first and leave the additive migrations and replay history in place.

References include [AcceptThis signup](https://github.com/D3Brooksster/AcceptThis#connect-a-signup-form),
[rotation](https://github.com/D3Brooksster/AcceptThis#server-token-rotation),
[receiver example](https://acceptthis.co.uk/examples/token-receiver.mjs),
[Google email authority](https://developers.google.com/identity/sign-in/web/backend-auth)
and [Render service configuration](https://render.com/docs/configure-environment-variables).
