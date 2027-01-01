import "dotenv/config";
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express, { NextFunction, Request, Response } from "express";
import { browserAccess } from './middlewares/browserAccess';
import { checkPasscodeKey, schedulePasscodeMigration } from './utils/messagePasscodes';
import cookieParser from "cookie-parser";
import { startMediaCleanup } from './jobs/mediaCleanup';
import pool from './config/database.config';
import passport from './config/passport';
import authRoutes from './routes/authRoutes';
import { getPolicy } from './controllers/policyController';
import messageRoutes from './routes/messageRoutes';
import userProfileRoutes from './routes/userProfileRoutes';
import adminRoutes from './routes/adminRoutes';
import webhookRoutes from './routes/webhookRoutes';
import { brevoEvents, emailLinks } from './email/routes';
import { startEmailWorker } from './email/worker';

// Import for cron job
import cron from 'node-cron';
import { deleteInactiveAccounts } from './jobs/accountCleanupJob';
import { log, warn } from './utils/logger';
import { registerAcceptThisReceiver, startAcceptThisTokenMaintenance } from './utils/acceptThisTokens';

// Silence console.log and console.warn in production
if (process.env.NODE_ENV !== 'development') {
  console.log = () => {};
  console.warn = () => {};
}

const app = express();
app.set('trust proxy', 2);

// The signature covers the original bytes. Do not parse or log token deliveries.
registerAcceptThisReceiver(app);

// Keep personalised responses, errors and single-use links out of shared caches.
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, noarchive');
  next();
});

// Cloudinary signs the exact request bytes, so its route must run before express.json().
app.use('/api/webhooks', webhookRoutes);
// Authenticated by scoped tokens, not by cookies. Email clients POST directly.
app.use('/api/webhooks', brevoEvents);
app.use('/api/email', emailLinks);
app.use(cookieParser());
app.use('/api', browserAccess(process.env.FRONTEND_URL!));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Set Content Security Policy to control framing
app.use((_, res, next) => {
  const frameAncestors = process.env.CSP_FRAME_ANCESTORS || "'none'";
  res.setHeader('Content-Security-Policy', `frame-ancestors ${frameAncestors}`);
  next();
});

app.use(passport.initialize());

app.use((req, res, next) => {
  log('Incoming request:', req.method);
  next();
});

app.use('/api/auth', authRoutes);
app.get('/api/policies/:kind', getPolicy);
app.use('/api', messageRoutes); // Assuming this is for general messages, e.g. /api/messages
app.use('/api/profile', userProfileRoutes);
app.use('/api/admin', adminRoutes);

app.get(
  "/",
  (req, res) => {
    res.send("its working");
  }
);

const PORT = parseInt(process.env.PORT || '3000', 10);
function onListening() {
  log(`Server listening on port ${PORT} in ${process.env.NODE_ENV}`);

  if (process.env.NODE_ENV === 'development') {
    log('Cloudinary notification URL (if any):', process.env.CLOUDINARY_NOTIFICATION_URL || 'using account webhook');
  }

  startMediaCleanup();
  startEmailWorker();
  startAcceptThisTokenMaintenance();
  schedulePasscodeMigration();

  // Expiry is checked on every request, even between cleanup runs.
  setInterval(() => {
    pool.query('DELETE FROM pending_signups WHERE expires_at <= NOW()')
      .catch(() => console.error('Could not remove expired signups.'));
    pool.query('DELETE FROM passcode_attempts WHERE expires_at <= NOW()')
      .catch(() => console.error('Could not remove expired passcode attempts.'));
  }, 60_000).unref();

  // Schedule the inactive account cleanup job
  cron.schedule('0 0 * * *', async () => {
    log('Running scheduled job: deleteInactiveAccounts at midnight');
    try {
      await deleteInactiveAccounts();
      log('Scheduled job: deleteInactiveAccounts completed successfully.');
    } catch (error) {
      console.error('Scheduled job: deleteInactiveAccounts encountered an error:', error);
    }
  }, {
    timezone: "UTC" // Explicitly setting UTC, can be adjusted as needed
  });
  log('Inactive account cleanup job scheduled to run daily at midnight UTC.');
}

// Prepare the schema before accepting traffic, including on first deploy.
const migrations = [
  '202612241200_link_redemption.sql',
  '202612241500_first_reaction.sql',
  '202612251500_account_plans.sql',
  '202612252200_signup_agreements.sql',
  '202612281100_signup_consent.sql',
  '202612281200_acceptthis_tokens.sql',
  '202612291200_passcode_attempts.sql',
  '202612291215_message_passcodes.sql',
  '202612311800_engagement_email.sql',
  '202701010300_email_invitation.sql',
  '202701010301_email_reporting.sql',
  '202701010600_email_report_scope.sql',
  '202701010800_email_review.sql',
];
const prepareMessages = migrations.map(file => readFileSync(join(__dirname, '../migrations', file), 'utf8'));
pool.query(prepareMessages.join('\n')).then(checkPasscodeKey).then(() => {
  const server = app.listen(PORT, onListening);
  server.setTimeout(300000);
}).catch(async error => {
  console.error('Failed to prepare the application schema', error);
  process.exitCode = 1;
  await pool.end();
});
