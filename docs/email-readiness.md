# Email readiness before the birthday pilot

1 January 2027 · Local code review and simulated delivery. No live test sends, provider changes or new inbox inspection.

## Pilot decision

Use the signed-in dashboard to check for reactions during the pilot. Keep optional sends out of the pilot until the sender and privacy owner have verified the delivered messages and agreed how to handle measurement. Account signup, accepting policies, allowing website analytics and opting in to an email each serve different purposes. None supplies permission for individual email tracking. Do not make access to the service or privacy rights depend on agreeing to tracking.

## What the application does

| Flow | Control and expected outcome |
| --- | --- |
| Reaction ready | The signed-in sender chooses a separate account-wide switch in Profile or after creating a surprise. A newly playable video after opt-in is eligible for 24 hours. Pending, rejected, deleted or missing video and text replies do not qualify. A unique claim allows one attempt per reaction. The email points to the dashboard, with no video, private link or viewer name. No email goes to the surprise recipient. |
| Personalised suggestions | Require the current AcceptThis reminders decision twice, matching site, purpose, versions and grant time, plus local and provider checks. An invitation, a policy receipt or a news choice never suffices. The first suggestion is due after 48 hours and the next seven days after the first playable reaction, subject to activity checks. Each has a 24-hour window. The worker caps attempts at two per address in 30 days. |
| Stop and recovery | GET and HEAD show confirmation. POST, including one-click mail clients, stops the corresponding stream. Profile can stop marketing independently of AcceptThis. The local marketing suppression survives account removal. Preserve `REACTLYVE_EMAIL_HASH_KEY` separately and reconcile newer withdrawals and delivery claims before restarting a restored worker. |
| Delivery evidence | API acceptance alone leaves delivery unconfirmed. A timeout can leave the result unknown. Never replay an ambiguous attempt. Polling requests a specific message and terminal delivery event, excluding opens and clicks. The isolated webhook path ignores engagement events. |
| Shared Brevo account | Set `REACTLYVE_BREVO_POLL_ONLY=true` and omit the webhook token. Previously a leftover token could allow an unrelated sender's event to change Reactlyve suppressions. Poll-only now rejects webhook calls before parsing them, including with a valid old token. Direct unsubscribe remains available. Never route account-wide events here. Confirm an existing isolated webhook integration is not required before switching modes. |

See [configuration, cadence and diagnostics](engagement-email.md). Check sender-specific blocks before a batch. A provider outage or inconsistent list should defer the batch. A withdrawal cannot recall mail already handed off. Keep the original reminders launch date when resuming and verify form and privacy pins against the current published versions. Do not reset grants, clear suppressions or backfill.

## From trigger to request

Reactlyve sends three emails to the account holder. The [email migration](../migrations/202612311800_engagement_email.sql) records when a video first becomes playable, including after later moderation. Its views supply the [worker](../src/email/worker.ts) with due events.

| Template | Trigger and checks | Action in both versions |
| --- | --- | --- |
| `reaction_ready` | `email_alerts` matches the recorded time against the sender's own alert switch. The video must still be playable. | Open my dashboard at `https://reactlyve.com/dashboard`. **Turn off reaction alerts** affects only this switch. |
| `getting_started` | `email_reminder_schedule` selects accounts 48–72 hours after signup. A previous surprise, even a deleted one, rules this out. | Make this idea my own at `https://reactlyve.com/create?idea=birthday-1`. |
| `next_surprise` | The first playable reaction sets the follow-up time. At 168–192 hours the original reaction must still qualify and there must be no newer surprise. | Write my invitation at `https://reactlyve.com/create?idea=long-distance-2`. |

`runEmailBatch` checks sender blocks and `dispatch` claims each event once in `email_deliveries`. Both suggestions require two [reminders checks](../src/email/permissions.ts) around the activity lookup. All three recheck `email_candidates` and suppression before handoff. [sendBrevo](../src/email/brevo.ts) calls the [shared renderer](../src/email/templates.ts) once and posts `htmlContent` and `textContent` together to `/v3/smtp/email`. Both parts explain why the email was sent. Only the suggestions include **Unsubscribe from marketing emails** and the AcceptThis `#preferences/<site>` link. The [opt-out route](../src/email/routes.ts) determines scope from the original delivery.

The [signup consent request](../src/utils/signupConsent.ts) can ask AcceptThis to verify an address. AcceptThis owns verification, preference and rights mail. The [returning member invitation](../src/email/invitation.ts) is an in-app prompt. Neither path is a Reactlyve send.

## Offline review

Run `npm run preview:emails` to generate `build/email-previews/mobile.html` (360 px) and `desktop.html` (680 px). Open the files locally. Each shows all three templates alongside their plain text. Actions are inert, text URLs use `https[:]//` and the opt-out token is synthetic. The command uses no delivery configuration, worker or database.

`npm test -- --runInBand src/email src/controllers/signup.test.ts src/controllers/messageWrites.test.ts` exercises simulated delivery. The tests inspect the serialised request, including exact destinations, controls, headers and tracking flags. Local rendering and mocked responses cannot establish what arrives in an inbox.

## Where measurement remains

The existing frontend review in `docs/email-privacy-review/README.md` recorded a shared Free account, per-contact tracking controls enabled, unknown contacts untracked, anonymous transactional tracking off, one month of transactional logs and previews off. These are earlier observations. Recheck them before rollout. Earlier AcceptThis deliveries contained a pixel. No delivered Reactlyve sample established how direct mail is transformed.

- All three direct templates set `to[].contactPixelTrackingConsent=false` and `to[].removeTrackingPixel=true`. The [Brevo sending API](https://developers.brevo.com/reference/send-transac-email.md) requires the per-contact feature for the first flag to anonymise opens and clicks. [Brevo restricts pixel removal to Enterprise](https://developers.brevo.com/changelog/2026/10/29). Free accepts and ignores the removal flag. Even supported removal leaves click tracking unchanged. [Anonymous measurement](https://help.brevo.com/hc/en-us/articles/11643306229906-Can-I-anonymize-the-tracking-of-opens-and-clicks-for-my-emails) can still count events.
- AcceptThis verification, preference and rights emails use a separate service. Verify its deployed sender and payload independently, including a known-positive contact on the shared account. Reactlyve flags and delivery switches do not govern those messages. Browser removal of tracking parameters at the destination cannot undo an earlier provider redirect.
- Have the privacy owner assess pixels, decorated links, any valid exception or separate consent, objection and deletion arrangements against [ICO guidance](https://ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/what-are-storage-and-access-technologies/). Ask Brevo to confirm how both forms of measurement can be disabled, what is retained outside transactional logs and whether private URLs reach redirect or reporting systems. Never assume one month's retention covers every category.

## Controlled inbox plan before rollout (requires separate approval)

1. Use a non-production database, synthetic accounts, dedicated sender and inboxes with explicit authorisation. Restrict each run to one `REACTLYVE_EMAIL_TEST_RECIPIENT`. The templates point at production domains, so inspect their source offline and exercise opt-outs against an isolated host only. Never forward private URLs to external link checkers.
2. Sample one alert and both suggestions for each approved test tracking choice (unknown, negative and positive). Check AcceptThis verification separately. With remote loading off, inspect each raw message for a single delivery with `text/plain` and `text/html` alternatives. Decode both locally and compare copy, reason, controls and destinations against the request. Check remote images, CSS resources and hidden pixels even if the client displays none.
3. Check From, Reply-To, recipient, subject, signatures and a single unchanged pair of `List-Unsubscribe` and `List-Unsubscribe-Post` headers. Compare every decoded URL, including idea queries and the exact AcceptThis fragment. The existing clickable opt-out contains a bearer token. Rewriting could disclose it to a redirect service even if confirmation strips added parameters. Stop on token forwarding, unexpected tracking or broken controls. Verify recipient attribution in provider reports using only approved synthetic interactions.
4. Confirm opt-in precedes eligibility, concurrent workers send once, rejection suppresses alerts, and a withdrawal before handoff stops the relevant send. Exercise login-free GET, HEAD and scoped one-click POST on the isolated host. Check blocklist failure, bounce, delayed delivery and timeout handling. Never count a mail scanner, open or click as a person's decision. Verify opt-out still works while sending is paused.
5. Record the date, plan, sender, versions, pass/fail per route and owner's decision. Keep addresses, tokens, raw messages and identifiers out of the repository. Recheck after changes to provider plan, credentials, account settings, policies or delivery code. Any paid plan, provider change, live send or deployment requires separate approval.
