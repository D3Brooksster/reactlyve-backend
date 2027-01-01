# Reactlyve Backend

## Operational readiness

- [PostgreSQL backup and restore](docs/postgres-backup.md) covers Render recovery and a disabled, independently encrypted daily backup job.
- [Media and key recovery](docs/media-and-key-recovery.md) covers Cloudinary, deletion, configuration and separate key custody.
- [Email readiness](docs/email-readiness.md) covers consent, delivery and the checks required before the birthday pilot.

For a new one-time start, `POST /api/reactions/init/:messageId` requires the existing link, session and any passcode plus literal `oneTake: true` and `recordingReady: true`. The client asserts readiness only after explicit consent, a successful local audio/video sample and native recording start. Missing readiness returns HTTP 400 before quota or redemption. Repeated starts for the claimed session return 409. Recover by retrying the identical original upload with its existing reaction ID. After approval, release the compatible frontend before enforcing this API change.

This is the backend service for the Reactlyve application, providing API endpoints for user authentication, messaging, profile management, and administrative tasks. It features Google OAuth 2.0 integration, a robust messaging system with media support via Cloudinary, and user role management.

## Features

*   **Authentication:**
    *   Google OAuth 2.0 for user sign-up and login.
    *   JWT (JSON Web Tokens) for securing API access.
    *   Tokens are set in an HTTP-only `token` cookie to mitigate XSS risks.
    *   OAuth login uses a short-lived `state` cookie to prevent CSRF attacks.
*   **User Management:**
    *   User roles: `user`, `admin`, `guest`.
    *   Users can view their profile and delete their own account.
    *   Users can update their image and video moderation preferences. Only admins can edit limits or reset dates.
*   **Messaging System:**
    *   Send text messages.
    *   Upload and send image and video messages (stored on Cloudinary).
    *   Shareable message links protected by passcodes that can be verified.
    *   Video reactions to messages.
    *   Text replies to messages and reactions.
*   **Admin Panel:**
    *   View all registered users.
    *   Update user roles.
    *   Remove users from the system.
    *   Assign plans, grant Special Occasion credits and customise message and reaction limits.
    *   View detailed user information.
*   **Automated Jobs:**
    *   Daily cleanup of inactive user accounts (and their associated data, including Cloudinary assets) after 12 months of inactivity.

## Getting Started

### Prerequisites

*   Node.js 22.24.0 (the version specified in `package.json`)
*   PostgreSQL (e.g., version 12 or higher)
*   A Cloudinary account for media storage.

### Installation

1.  **Clone the repository:**
    ```bash
    git clone <your-repository-url>
    ```
2.  **Navigate to the project directory:**
    ```bash
    cd reactlyve-backend
    ```
    (Or the actual name of the directory if different)
3.  **Install dependencies:**
    ```bash
    npm install
    ```

### Database Setup

1.  **Ensure PostgreSQL is running** and you have access to create a database and user.
2.  **Create a database** for the application (e.g., `reactlyve_db`).
3.  **Set up the database schema:**
    *   The initial database schema (tables like users, messages, etc.) can be set up using the `migration.sql` file located in the project root. This file should be executed against your newly created database.
        ```bash
        psql -U your_postgres_user -d your_database_name -f migration.sql
        ```
    *   The project also uses incremental migrations located in the `migrations/` directory. For example, `migrations/V1__add_last_login_to_users.sql` adds the `last_login` column to the `users` table. These should be applied in order after the base schema.
    *   *Note:* For a more robust migration management system, consider integrating tools like Flyway or `node-pg-migrate` if not already implicitly used. The current setup requires manual application or a custom script.

### Running the Application

*   **Development Mode:**
    The application uses `ts-node-dev` for live reloading during development.
    The `npm run dev` script sets `NODE_ENV=development` so debug logs (such as profile update logging) are printed.
    ```bash
    npm run dev
    ```
    This will typically start the server on the port specified in your `.env` file (e.g., 3000).

*   **Production Mode:**
    1.  Build the TypeScript code:
        ```bash
        npm run build
        ```
        This compiles the TypeScript files into JavaScript in the `dist/` directory.
    2.  Start the server:
        ```bash
        npm start
        ```

## Configuration (Environment Variables)

Create a `.env` file in the root directory of the project and populate it with the following variables:

```env
# Server Configuration
PORT=3000
NODE_ENV=development # or 'production'
FRONTEND_URL=http://localhost:3001 # URL of your frontend application for CORS and redirects
MESSAGE_PASSCODE_ENCRYPTION_KEY= # Required. Supply a stable, random 32-byte key encoded in base64.
CSP_FRAME_ANCESTORS='none' # Allowed origins for framing. Use 'none' to disallow

# Administrative Accounts
ADMIN_EMAILS=admin1@example.com,admin2@example.com # Comma-separated list

# Database Configuration
DATABASE_HOST=localhost
DATABASE_PORT=5432
DATABASE_NAME=your_database_name # e.g., reactlyve_db
DATABASE_USER=your_postgres_user
DATABASE_PASSWORD=your_postgres_password

# Google OAuth 2.0 Credentials
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_CALLBACK_URL=http://localhost:3000/api/auth/google/callback # Adjust if your port or path differs

# Cloudinary Credentials
CLOUDINARY_CLOUD_NAME=your_cloudinary_cloud_name
CLOUDINARY_API_KEY=your_cloudinary_api_key
CLOUDINARY_API_SECRET=your_cloudinary_api_secret
CLOUDINARY_OVERLAY_PUBLIC_ID=Reactlyve_Logo_bi78md
CLOUDINARY_OVERLAY_WIDTH_PERCENT=0.3

# Notification URL for Cloudinary to POST moderation results
# This value is included with each upload and manual review request so
# callbacks are sent directly to your server. If unset, Cloudinary will
# use any account-level webhook you have configured.
CLOUDINARY_NOTIFICATION_URL=http://localhost:3000/api/webhooks/cloudinary

# The URL must be publicly accessible. Check the Cloudinary dashboard for
# failed webhook attempts when debugging callbacks.

# Cloudinary's AWS Rekognition add-on handles moderation, so no additional AWS keys are required

# File Uploads
UPLOAD_DIR=uploads

# JWT Configuration
JWT_SECRET=your_very_strong_and_secret_jwt_key # Secret for signing JWTs
JWT_EXPIRES_IN=1h # Token expiry, e.g., 1h or 7d
```

**Note:** Ensure `GOOGLE_CALLBACK_URL` matches the redirect URI configured in your Google Cloud Console for the OAuth client.

### Browser access and message protection

Set `FRONTEND_URL` to the trusted web application URL. The API allows
credentialed browser requests from that exact origin. Cookie-authenticated
writes must include the origin. Google sign-in navigations and signed provider
callbacks keep their own checks.

Generate `MESSAGE_PASSCODE_ENCRYPTION_KEY` once per environment using 32 random
bytes in standard base64. Store it as a secret outside PostgreSQL and share the
same key across replicas. Back it up securely with your recovery credentials.
Losing the key makes protected codes unrecoverable. Changing it requires
re-encrypting existing values first.

The sender can still retrieve a code from the message detail page. Lists return
`hasPasscode`. New codes use authenticated encryption and live only on the
message. Two minutes after startup, the API migrates legacy codes in locked
batches and clears redundant link copies. Use a version that understands the
encrypted format when rolling back. Old database backups may still contain
readable codes.

PostgreSQL shares retry limits across API instances. Failure records expire
after 15 idle minutes. Guest reaction and reply uploads share two slots per
process with a 50 MiB file limit. A busy instance returns HTTP 429 with a
`Retry-After` header.

### Configuring AcceptThis policy review

Verify `ACCEPTTHIS_SIGNUP_POLICIES=terms,acceptable` before release. A missing,
incomplete or unsupported production list pauses account creation and protected
operations. Only explicit `NODE_ENV=development` or `NODE_ENV=test` allows the
legacy local modes of immediate creation (unset) or Terms alone (`terms`).
Existing users can sign in, view or delete their account and log out. Other
authenticated operations require current agreements. If a required document is
unpublished or AcceptThis is unavailable, these operations and new signups pause.

For **Create account**, GET `/api/auth/signup/prepare` with credentials for the
challenge and policy list. POST the challenge and both explicit agreements to
the same endpoint using the signup JSON format below. Navigate to
`/api/auth/google?signup={attempt}` using the returned random launch identifier.
A signed HTTP-only cookie carries just the approved editions, bound first to
that launch, then its OAuth state and finally the pending signup. A regular
`/api/auth/google` navigation starts without approvals. No Google callback
confirms a policy or records an optional email choice.

A new Google user receives a ten-minute, HTTP-only `pending_signup` cookie.
The API stores the pending profile separately and deletes expired attempts every minute.
Calls to `/api/auth/signup` use credentials and the origin configured by `FRONTEND_URL`.
GET returns `{challenge, policies: [{kind, version}]}` with only outstanding
editions. When earlier choices or saved receipts still match, `approved`
lists those editions separately. POST JSON must echo
`{challenge, agreements: [{kind, version, agreed: true}]}` for each outstanding
edition. Send `agreements: []` when all are approved. The server rechecks the
current policy list and requires every receipt before creating the account.
DELETE cancels the attempt. A 401 requires fresh sign-in, a 409 requires another review
and a 503 means the service is temporarily unavailable.

For optional contact choices, use the separate `GET /api/auth/signup/preferences`
with the pending cookie and the same origin. A 204 hides the optional form.
Only explicit opt-ins add `preferences: {form, privacy, choices}` to POST.
Account creation commits before delivery and successful responses can include
`marketing` with `confirmed`, `requested`, `unchanged` or `unavailable`.
The old `requestSignupEmail: true` response remains available to existing
bundles that omit `preferences`. See the [activation and recovery guide](docs/acceptthis.md)
for server verification, database changes, Render configuration and token rotation.

The [engagement email guide](docs/engagement-email.md) covers requested reaction
alerts, the independent `reminders` permission, sender authentication, suppression
and delivery checks. Brevo delivery is off by default.

For each policy, the backend sends agreement details and either an opaque account
reference or the account email, never both. Email linking is enabled per policy in
AcceptThis. When it is required, the API returns `emailRequired: true` on the policy.
Explain this to the user and echo the flag in the submitted agreement. The API always
reads the address from the Google signup or authenticated account. No email or customer
reference belongs in the browser submission. Changing the linking mode requires review
even when the document version stays the same.

Only the main English edition is supported. AcceptThis source links must pin
`?area=*&lang=en&source={version}&v={version}`. If AcceptThis selects a regional
edition for the backend or returns mismatched versions, review pauses.

The backend saves each validated receipt on the pending attempt so retries can reuse it.
On completion, the account keeps the reference and the receipt IDs, kinds, versions
and timestamps, along with the linking mode. Cookie choices and permission to record
a reaction remain independent.

On an existing account, `GET /api/profile/me` includes `policyReview` with the value
`current`, `required` or `unavailable` when enabled. Protected calls return 428
(`POLICY_REVIEW_REQUIRED`) or 503 (`POLICY_REVIEW_UNAVAILABLE`) if review is needed
or cannot be checked. `GET /api/auth/agreements` lists only versions still due.
Submit them using the same POST format as signup. Refresh the list after any partial
failure. Each new receipt replaces the account’s previous receipt for that policy.
Protected calls cache published versions for up to 60 seconds. Agreement reviews
always fetch current versions. Public recipient routes are unaffected.

### Subscription Terms for manual purchases

Keep `subscription` out of `ACCEPTTHIS_SIGNUP_POLICIES`. A signed-in customer
reviews the current Subscription Terms separately for Plus, Creator or a
Special Occasion credit. `GET /api/auth/subscription-agreement` returns the
same challenge and policy format as signup with just `subscription`. Submit
the same POST format to that endpoint after the customer checks the box.
Successful confirmation, or a GET with a current receipt, returns
`{current: true, version}`. Refresh the review on HTTP 409.

One receipt covers that edition and email-linking mode across all three offers.
Confirming terms records a receipt only. Agree the order separately by email
before using the admin plan controls. Each paid activation, upgrade or extra
credit checks the recipient's receipt against the live edition. HTTP 409
(`SUBSCRIPTION_AGREEMENT_REQUIRED`) means the customer must confirm the current
terms in Reactlyve. HTTP 503 (`SUBSCRIPTION_AGREEMENT_UNAVAILABLE`) means the
edition could not be verified. Neither changes the account allowance.
An unchanged base plan, a downgrade from Creator to Plus, and a return to Free
do not require a new subscription confirmation.

## API Endpoints

The API provides several route groups for different functionalities:

*   **`/api/auth`**: Handles user authentication.
    *   Google login initiation and callback.
    *   OAuth requests include a `state` value stored in an `oauth_state` cookie and validated on callback.
    *   Fetching current authenticated user details.
    *   Logging out via `POST /api/auth/logout` (clears the auth cookie).
   *   **`/api/messages`** (and related routes for reactions/replies): Manages the messaging system.
      *   Creating, retrieving, updating, and deleting messages.
      *   Verifying passcodes for protected links.
      *   Managing message reactions and replies.
*   **`/api/profile`**: User profile operations.
    *   Viewing user's own profile.
    *   Deleting user's own account.
    *   Updating profile settings, including moderation preferences.
*   **`/api/admin`**: Admin-specific operations.
    *   Listing users.
    *   Modifying user roles.
    *   Removing users.
*   Setting user message/reaction limits and moderation preferences.
*   Retrieving detailed user information, including moderation settings.
*   Getting pending moderation counts for all users via `GET /api/admin/moderation/pending-counts`.
    The response for each user contains `messages_pending`, `reactions_pending`,
    and `pending_manual_reviews` (the sum of the two). Example:

    ```json
    [
      {
        "id": "<user-id>",
        "email": "user@example.com",
        "name": "Jane",
        "messages_pending": 1,
        "reactions_pending": 0,
        "pending_manual_reviews": 1
      }
    ]
    ```
*   Fetching Cloudinary IDs of items awaiting manual review for a specific user.
    Use `GET /api/admin/users/:userId/pending-moderation`, which returns:

    ```json
    {
      "messages": [ { "id": "<uuid>", "publicId": "messages/abc123" } ],
      "reactions": [ { "id": "<uuid>", "publicId": "reactions/def456" } ]
    }
    ```
*   **`/api/webhooks`**: Endpoints for third-party callbacks, currently handling Cloudinary moderation results.

For detailed information on specific endpoints, request/response formats, and parameters, please refer to the route definitions in `src/routes/` and the corresponding controller logic in `src/controllers/`.

## Account plans

An administrator can assign a plan in the admin portal or send an authenticated `PUT /api/admin/users/:userId/plan`. Assigning a plan is manual and never charges the account. A plan is independent of the guest, user or admin role.

| Request body | Messages | Reactions | Per new message |
| --- | --- | --- | --- |
| `{"plan":"free"}` | 3 total | 9 total | 3 |
| `{"plan":"plus"}` | 10 per calendar month | 30 per calendar month | 5 |
| `{"plan":"creator"}` | 40 per calendar month | 150 per calendar month | 20 |
| `{"plan":"special-occasion","expectedCredits":0}` | 1 extra | 10 for that message | 10 |

Free is the default for new signups. Changing the base plan preserves current usage until a monthly period rolls over. It leaves existing message caps, roles and separate credits intact. Editing account limits or the reset date via `PUT /api/admin/users/:userId/limits` marks the base plan as `custom`. Setting a custom per-message limit also updates existing ordinary messages. Changing moderation settings alone leaves the plan unchanged.

The admin user list, user details and `GET /api/profile/me` expose `planId` and `specialOccasionCredits`. Assignment returns the updated account in `{ "user": ... }`. To grant one extra credit, use the account's current `specialOccasionCredits` as `expectedCredits`. If another operation changed the balance, the API returns HTTP 409. Refresh the account and confirm the grant is still needed before trying again.

A sender can spend one credit by including `useSpecialOccasion=true` and a new UUID v4 in `specialOccasionRequestId` when creating a message. Reuse that same ID if the request needs retrying. This message and its reactions have separate limits, independent of the sender's normal allowance.

## Scheduled Tasks

This section describes automated jobs that run as part of the application.

### Inactive Account Cleanup Job

*   **Purpose:** This job automatically deletes user accounts that have been inactive for a period of 12 months. Inactivity is determined by the `last_login` timestamp. If `last_login` is null, the `created_at` timestamp is used. This helps maintain data hygiene, manage database size, and comply with potential data retention policies.
*   **Schedule:** The job runs daily at midnight UTC.
*   **Data Deletion:** When an account is identified as inactive, the following data associated with the user is deleted:
    *   The user's account from the `users` table.
    *   All messages sent by the user from the `messages` table.
        *   Any images associated with these messages stored on Cloudinary are also deleted.
    *   All reactions made by the user from the `reactions` table.
        *   Any videos associated with these reactions stored on Cloudinary are also deleted.
    *   All replies related to the user's reactions.
    *   The user's profile picture, if stored on Cloudinary.
*   **Technical Implementation:**
    *   The core logic for the job is implemented in `src/jobs/accountCleanupJob.ts`.
    *   The job is scheduled using `node-cron` within the main application file `src/index.ts`.

## Project Structure

A brief overview of key directories within the `src/` folder:

*   `src/config`: Contains configuration files, such as database connection settings (`database.config.ts`) and Passport.js strategy setup (`passport.ts`).
*   `src/controllers`: Houses the controller functions that handle incoming API requests, process data, and send responses.
*   `src/entity`: Defines data models or interfaces (e.g., `AppUser.ts`) representing the structure of data entities.
*   `src/jobs`: Includes modules for scheduled tasks or background jobs, like the `accountCleanupJob.ts`.
*   `src/middlewares`: Contains custom middleware functions used in the request-response cycle (e.g., for authentication, authorization, error handling).
*   `src/routes`: Defines the API routes and maps them to controller functions.
*   `src/utils`: Utility functions and helper modules (e.g., `cloudinaryUtils.ts` for Cloudinary interactions).
*   `migrations/`: Contains SQL migration files for evolving the database schema over time.

## Moderation Workflow

Image and video uploads can be automatically checked for inappropriate content.
Users may enable or disable moderation from the frontend. Guest accounts start
with both image and video moderation enabled by default. When enabled, uploads
are scanned using Cloudinary's AWS Rekognition add-on (`aws_rek` for images and
`aws_rek_video` for videos) and the results are stored
in the new `moderation_status` and `moderation_details` columns on the
`messages` and `reactions` tables. Assets that are flagged are marked as
`rejected` and can be submitted for manual review via the
`/messages/:id/manual-review` or `/reactions/:id/manual-review` endpoints.
When moderation is turned off for a user, the stored status is `not_required`.
These endpoints now simply mark the record as `manual_review` without
re-submitting the asset to Cloudinary. Moderators can override the rejection
directly from the AWS Rekognition tab in the Cloudinary console.
If a webhook is configured in Cloudinary, the final decision will be posted back
to the backend. When a moderation decision is returned with status `approved`,
the webhook handler calls Cloudinary's `explicit` API to generate the overlay
and thumbnail derivatives so they appear alongside the original asset. The
overlay image used can be customized via the `CLOUDINARY_OVERLAY_PUBLIC_ID`
environment variable. The width of the overlay is relative to the underlying
asset and can be adjusted via `CLOUDINARY_OVERLAY_WIDTH_PERCENT` (defaults to
`0.3`).
To avoid race conditions where Cloudinary reports the asset too soon,
the server now retries the `explicit` request several times with a short
delay. Rejected assets will not have derivatives until they are manually
approved.

Video moderation results may arrive asynchronously via Cloudinary. The
`/api/webhooks/cloudinary` endpoint receives these callbacks and updates the
database once moderation is complete.

If callbacks do not appear, confirm the endpoint is publicly reachable and check
the "Webhooks" log in your Cloudinary dashboard for delivery attempts.

When running in development mode, both upload requests and incoming webhook
payloads are printed to the console so you can verify Cloudinary is attempting
to reach the backend. The logged upload output now includes the complete POST
body sent to Cloudinary for easier debugging of moderation settings.
The webhook handler also logs the response from Cloudinary's `explicit` API,
so you can confirm derived assets were generated.

Database changes required for these features are located in the
`migrations` folder and include additional moderation columns and indexes.

If you run the server from the compiled `dist` folder, remember to execute
`npm run build` after pulling updates so the moderation queries are included.

## Running Tests

The project is set up with Jest for unit and integration testing.

To run the tests:

```bash
npm test
```

This command will execute all test files (typically `*.test.ts` or `*.spec.ts`) found in the project. Ensure your test environment is configured correctly (e.g., separate test database if needed, environment variables for tests).

## Contributing

(Placeholder: Guidelines for contributing to the project would go here. e.g., coding standards, branch strategy, pull request process)

## License

This project is licensed under the ISC License (as per `package.json`).
