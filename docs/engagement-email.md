# Reactlyve email setup

See the [pre-pilot email review](email-readiness.md) for what has been tested locally, the limits of Brevo Free and the controlled inbox checks still needed.

Delivery starts **off**. This implementation does not publish policies, provision Brevo, copy contact lists or activate production. Reactlyve selects the sender account, checks permissions and renders each individual email. Brevo handles delivery. The signup consent service keeps its own sender and credentials.

| Email | Timing and eligibility | Where to switch it off |
| --- | --- | --- |
| Your reaction is ready to watch | Once per newly playable video after the sender opts in. Checked every minute. A start, text reply, pending moderation or rejection does not count. | Profile, the control after creation or the alert footer |
| Need inspiration for your first surprise? | 48 hours after signup, provided no surprise was created, even if deleted later | AcceptThis or the marketing unsubscribe link |
| Who would you surprise next? | Seven days after the first eligible recorded reaction became playable, if still available and no newer surprise was created | AcceptThis or the marketing unsubscribe link |

Both suggestions require the independent **reminders** permission. Only account holders receive email. Each suggestion is attempted once per account at most. No more than two suggestions per address in a rolling 30 days. All three expire 24 hours after their scheduled time. The system never relies on an inferred share, open, view, recipient identity or message contents.

## 1. Install email support for the first time with delivery off

This step applies to the initial email schema rollout only. For the recording readiness release, deploy the compatible frontend before the backend as described in the [release notes](../README.md#operational-readiness).

- Deploy the backend first. It applies `202612311800_engagement_email.sql` at startup. Keep migrations in the repository root. Deploy the frontend and verify signup, Profile and sharing still work with the sender disabled. Use PostgreSQL in UTC.
- Check the privacy notice and data processing arrangements before launch. Explain the sender notification control, the two activity triggers and frequency, which providers receive data, how to withdraw, record retention and any tracking. Publishing a revised privacy notice or permission form pauses **all** previous AcceptThis permissions pending a new decision.
- [Authenticate the sending domain](https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC) and confirm a sender dedicated to Reactlyve. Check the plan and daily quota. On a shared account use sender polling only. Never forward events from other apps. Reconcile historical unsubscribes and complaints before launch. Marketing and transactional blocklists can differ.
- Review [tracking settings](https://help.brevo.com/hc/en-us/articles/37113920427922-About-email-tracking-pixels-and-the-CNIL-recommendation-in-Brevo). Requests explicitly decline per-contact pixel tracking and ask to remove the pixel. Provider support depends on plan and account settings. Verify delivered HTML and URLs, including click rewriting, with controlled inboxes before live use. Leave delivery disabled if tracking is inconsistent with your notice and permissions.

## 2. Configure the backend

Use server-side secrets only. Generate independent 32-byte random values encoded as 64 lowercase hexadecimal characters for each token and the hash key. Never reuse the AcceptThis signup credential or put any secrets in Vite.

| Variable | Value |
| --- | --- |
| `REACTLYVE_BREVO_CLIENT_ID` and `REACTLYVE_BREVO_CLIENT_SECRET` | Private machine-to-machine app with `transactional.email:read` and `transactional.email:write`. Reactlyve renews access tokens. |
| `REACTLYVE_BREVO_API_KEY` | Alternative dedicated API key only if both OAuth fields are absent |
| `REACTLYVE_EMAIL_FROM` | Verified bare sender, e.g. `hello@mail.reactlyve.com`. Replies go to support@reactlyve.com. |
| `REACTLYVE_EMAIL_HASH_KEY` | Stable secret for matching opt-outs. Back it up securely. Changing it without migrating existing suppressions breaks those matches. |
| `REACTLYVE_BREVO_POLL_ONLY` | Set to `true` in a shared account. This rejects incoming Brevo webhooks even if an old token is still set. Brevo's blocked contacts are checked for this sender before each due batch. An unavailable or inconsistent list stops the batch. |
| `REACTLYVE_BREVO_WEBHOOK_TOKEN` | Only for an isolated event stream. Leave unset in sender-only mode. |
| `REACTLYVE_EMAIL_TEST_RECIPIENT` | Optional exact address for an isolated rollout. Remove for a normal audience. An empty value blocks all delivery. |
| `REACTLYVE_EMAIL_ENABLED` | Set to `true` only when ready for requested alerts. Missing or invalid sender settings keep delivery off. |

For an **isolated account only**, configure [authenticated Brevo webhooks](https://developers.brevo.com/docs/secured-webhooks) with bearer authentication at `https://api.reactlyve.com/api/webhooks/brevo`. Send individual JSON events, without batching. Include transactional delivered, unsubscribed, hardBounce, spam, invalid and blocked events and marketing unsubscribes, complaints and hard bounces. A response of 204 acknowledges processing. Keep the receiver and hash key active during any pause. Exclude request bodies, auth headers and unsubscribe paths from logs.

A GET to the footer link shows a confirmation page. Only a POST changes the preference. A marketing opt-out immediately suppresses future marketing locally, independent of AcceptThis. Alert opt-outs disable that account setting. Hard bounces, complaints and transactional unsubscribes with no delivery or campaign reference block both channels. Never automatically clear local suppression on signup or a new permission record.

## 3. Enable optional suggestions separately

Deploy the AcceptThis Worker version with [the reminders permission check](https://github.com/D3Brooksster/AcceptThis#check-personalised-email-reminders-before-sending). Verify domain ownership and a published English notice. In **Consent database → Configure permissions**, add a clear independent choice such as:

> Email me up to twice a month with ideas based on whether I’ve created a surprise or received a reaction.

Use the site's actual ID. Configure the Worker secret `REMINDER_PERMISSION_KEYS` with the site ID mapped to the SHA-256 hex digest of the **64-character token string**, without a newline. Preserve other sites in the map. On Reactlyve's backend only, set the following.

| Variable | Value |
| --- | --- |
| `ACCEPTTHIS_REMINDER_TOKEN` | The dedicated plaintext token matching the Worker digest |
| `ACCEPTTHIS_REMINDER_FORM` and `ACCEPTTHIS_REMINDER_PRIVACY` | Positive integers matching the exact reviewed, published editions |
| `REACTLYVE_REMINDERS_FROM` | Launch time in UTC, formatted `YYYY-MM-DDTHH:mm:ssZ`. Use a new launch time to avoid historical campaigns. Leave unset to pause reminders. |

Only a verified, current grant from the correct site and editions can authorise sending. Check before inspecting activity and again before delivery. The decision must be at or after account creation. Signup confirmation can arrive during the first 48 hours. For the follow-up, the grant must predate the playable reaction. Recheck the published editions after policy changes. A declined, expired, unconfirmed or ambiguous permission skips that message. A rate limit pauses checks until the next UTC hour or the later Retry-After time, then checks start again within the original send window.

### Suggested addition to the privacy notice for review

> You can ask us to email you when a video reaction is ready to watch. This applies to all your messages. Turn alerts off in Profile or use the link in any alert.
>
> Separately, if you choose personalised reminders, we use your signup date, whether and when you created a surprise and when a reaction became available to suggest an idea. We may send one suggestion two days after signup and one a week after a reaction is ready. We do not use private messages, names of recipients or the contents of recordings to personalise these emails.
>
> We check your current reminder permission with AcceptThis using your account email. Brevo receives your email address, the email we send and delivery identifiers. Change your choices in the preference centre, or use the unsubscribe link to stop Reactlyve marketing emails. Unsubscribing from marketing does not turn off requested reaction alerts. A marketing unsubscribe continues to apply even if you later change your AcceptThis choices.
>
> We keep delivery records and the permission versions and dates used for reminders while you have an account. After an unsubscribe, complaint or delivery problem we may keep a coded reference to your email address, the date and the types of email to block, including after account deletion, so that we continue to respect that restriction.

Review provider retention, tracking, the basis for processing and international transfers against the actual account configuration before publishing.

## 4. Verify and monitor

Run `npm test -- --runInBand src/email src/controllers/signup.test.ts src/controllers/messageWrites.test.ts`. These tests use a temporary in-memory database and simulate the external requests. Use an isolated deployment with authorised test accounts for real inbox checks. Confirm reply address, plain text and HTML, dashboard and editable idea links, one-click headers, login-free opt-out, signed-in preference changes, provider events, withdrawals and no duplicate delivery. Links in the templates target the production Reactlyve domains.

The worker handles up to 20 alerts and five reminder candidates per minute per process, with a shared budget of 600 permission checks per UTC hour. In shared sender mode, use Brevo for delivery diagnostics. Profile's marketing stop applies immediately and never changes the user's alert setting. Check aggregate results without listing addresses.

```sql
SELECT kind, status, count(*) FROM email_deliveries
WHERE claimed_at >= now() - interval '7 days'
GROUP BY kind, status ORDER BY kind, status;
```

`sent` means Brevo accepted the request. A matching webhook or delivery check updates the status to `delivered` or `failed`. Investigate stale `checking`, `sending`, `unknown` and `rejected` results before action. Jobs with ambiguous outcomes are never replayed automatically. Delivery evidence is deleted on account removal. Suppressions retain only a keyed address digest, scope and timestamps to prevent re-enrolment.

To pause all sends, turn off `REACTLYVE_EMAIL_ENABLED` and restart the backend. Keep the opt-out endpoints deployed. To pause only suggestions, remove `REACTLYVE_REMINDERS_FROM` and restart.

## Existing accounts and admin reporting

Startup also applies `202701010300_email_invitation.sql`, `202701010301_email_reporting.sql` and `202701010600_email_report_scope.sql`. Keep the original UTC launch time when resuming reminders. It determines which accounts can receive the in-app invitation.

After a Google sign-in, Reactlyve can show the current optional reminder choice to accounts created before launch. It skips blocked accounts, local and sender suppressions, current grants and unavailable checks. Closing the invitation records dismissal on the account. If access fails before a choice, the invitation can appear at a later sign-in. It never changes reaction alerts.

Direct enrolment requires a fresh, matching Google verification and an explicit selection. AcceptThis only accepts the first decision. A previous choice, including a withdrawal, must be reviewed in the preference centre. Reactlyve never sends a confirmation link on the user's behalf in this flow.

### Reviewing paused reminders

On a fresh, matching Google sign-in, a returning member can also see a one-time link to review personalised reminders in AcceptThis. This includes people who joined after launch. Their latest verified choice must have enabled reminders on the same form under an earlier Privacy Notice, within the consent period and since account creation. A withdrawal, earlier dismissal, suppression, expired choice or unavailable check skips the review. A negative permission check alone is insufficient.

Release the Reactlyve-specific AcceptThis permission response for `review: true` first. Only the invitation flow requests it. Without the extra fields both prompts stay hidden. Delivery and reporting use the ordinary permission check. Startup applies `202701010800_email_review.sql`. The browser waits until it can show the prompt, then asks Reactlyve to recheck eligibility and reserve the display once per account and notice version. The record contains only the account ID, notice version and timestamp and is removed with the account.

Neither closing the prompt nor opening AcceptThis changes consent or reaction alerts. If the tab closes after the reservation, the prompt may be missed. Members can always use **Profile → Marketing emails** to verify their address and save a new choice in AcceptThis.

### Admin reporting

Open [Admin → Email communications](https://reactlyve.com/admin#email-communications) to check accounts, invitation responses and the past 30 days of email activity.

- The Overview returns totals only. Submit a name or email or select a status to see up to ten matches at a time. Both endpoints require an authenticated admin. Keep request and response bodies out of logs, traces and error reporting. Never put a search in a URL. **Clear** and **Refresh** remove results.
- On requires a current AcceptThis grant and clear local and sender checks. A past invitation choice does not establish permission. Pending indicates a decision being checked. An unavailable check is unknown. Off can include a withdrawal, an expired grant or no choice. Reaction alerts use their own switch.
- Reporting starts up to 40 permission checks per request with four at a time, stops starting checks after 12 seconds and stops at 120 total checks in the current UTC hour to preserve capacity for sign-ins and delivery. A narrower search can check an account directly. Unchecked accounts never count as confirmed. Admin sender summaries can be reused for one minute. Sending always uses its own checks.
- Sent includes confirmed deliveries and subsequent failures. Rejections are separate. Previews never create claims. Claims made under a test-recipient restriction are excluded from activity from the scope migration onwards. With sender polling enabled, Reactlyve looks up only its own message IDs, matching the recipient and checking the sender when supplied. Each of up to six rounds checks delivery and up to four final failure types separately, at most one request per minute across servers. Missing confirmations stay unconfirmed.
- Unsubscribes count distinct addresses across locally recorded marketing stops and alert switch-offs over 30 days. The sender blocklist shows current Brevo blocks separately because they can overlap. An AcceptThis withdrawal appears as no current consent. Its API does not distinguish withdrawal from expiry or a missing decision.
