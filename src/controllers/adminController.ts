import { Request, Response } from 'express';
import { query } from '../config/database.config';
import { accountDetails, AppUser } from '../entity/User';
import { BASE_PLANS, FIXED_RESET_DATE, monthStart } from '../plans';
import { extractPublicIdAndResourceType } from '../utils/cloudinaryUtils';
import { publishedSubscription, SignupError } from '../utils/acceptThis';
import { outstanding } from '../utils/agreements';
import { inTransaction } from '../utils/transaction';

import { deleteAccount } from '../utils/deleteAccount';
import { log } from "../utils/logger";
// AuthenticatedRequest interface removed, relying on global Express.Request augmentation

const accountColumns = `
  id, google_id, email, name, picture, role, blocked, created_at, updated_at, last_login,
  plan_id, special_occasion_credits, max_messages_per_month, current_messages_this_month,
  max_reactions_per_month, reactions_received_this_month, last_usage_reset_date,
  max_reactions_per_message, moderate_images, moderate_videos`;

export const getAllUsers = async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(`SELECT ${accountColumns} FROM users ORDER BY created_at DESC`);
    res.json(rows.map(accountDetails));
  } catch (error) {
    console.error('Error fetching all users:', error);
    res.status(500).json({ error: 'Failed to fetch users.' });
  }
};

export const setUserPlan = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  const { plan, expectedCredits } = req.body ?? {};
  const grant = plan === 'special-occasion';
  const keys = Object.keys(req.body ?? {});
  if (typeof plan !== 'string' || (grant
    ? keys.length !== 2 || !Number.isInteger(expectedCredits) || expectedCredits < 0 || expectedCredits >= 2147483647
    : keys.length !== 1 || !Object.prototype.hasOwnProperty.call(BASE_PLANS, plan)
  )) {
    res.status(400).json({ error: 'Provide a valid plan and the current credit balance for a one-off grant.' });
    return;
  }

  try {
    const result = await inTransaction(async client => {
      // Lock the recipient's plan and receipts until the change is complete.
      const { rows: [target] } = await client.query<Pick<AppUser, 'plan_id' | 'signup_agreements'>>(
        'SELECT plan_id, signup_agreements FROM users WHERE id = $1 FOR UPDATE', [userId]
      );
      if (!target) return { status: 404, error: 'User not found.' };

      const downgrade = plan === 'free' || (target.plan_id === 'creator' && plan === 'plus');
      if (grant || (!downgrade && target.plan_id !== plan)) {
        const policy = await publishedSubscription();
        if (outstanding([policy], target.signup_agreements).length) {
          return {
            status: 409, code: 'SUBSCRIPTION_AGREEMENT_REQUIRED',
            error: 'This user must accept the current Subscription Terms before activation.',
          };
        }
      }

      if (grant) {
        // Match the displayed balance to prevent simultaneous clicks granting two credits.
        const { rows } = await client.query(
          `UPDATE users
           SET special_occasion_credits = special_occasion_credits + 1, updated_at = NOW()
           WHERE id = $1 AND special_occasion_credits = $2 RETURNING ${accountColumns}`,
          [userId, expectedCredits]
        );
        if (!rows.length) return { status: 409, error: 'Credit balance has changed. Refresh before granting a credit.' };
        return { user: accountDetails(rows[0]) };
      }

      const limits = BASE_PLANS[plan as keyof typeof BASE_PLANS];
      const now = new Date();
      // Preserve in-period usage, role, separate credits and caps on existing messages.
      const { rows } = await client.query(
        `UPDATE users SET plan_id = $2,
           max_messages_per_month = $3, max_reactions_per_month = $4, max_reactions_per_message = $5,
           current_messages_this_month = CASE WHEN last_usage_reset_date >= $6 THEN current_messages_this_month ELSE 0 END,
           reactions_received_this_month = CASE WHEN last_usage_reset_date >= $6 THEN reactions_received_this_month ELSE 0 END,
           last_usage_reset_date = $7, updated_at = NOW()
         WHERE id = $1 RETURNING ${accountColumns}`,
        [userId, plan, limits.messages, limits.reactions, limits.perMessage, monthStart(now),
         plan === 'free' ? FIXED_RESET_DATE : now]
      );
      return { user: accountDetails(rows[0]) };
    });
    if (result.error) {
      const { status, ...body } = result;
      res.status(status).json(body);
    } else res.json(result);
  } catch (error) {
    if (error instanceof SignupError) {
      res.status(503).json({
        code: 'SUBSCRIPTION_AGREEMENT_UNAVAILABLE',
        error: 'Could not verify the current Subscription Terms. Please try again.',
      });
      return;
    }
    console.error('Error assigning a plan:', error);
    res.status(500).json({ error: 'Failed to assign plan.' });
  }
};

export const updateUserRole = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  const { role: newRole } = req.body;

  if (!['guest', 'user', 'admin'].includes(newRole)) {
    res.status(400).json({ error: 'Invalid role specified. Must be one of: guest, user, admin.' });
    return;
  }

  // Prevent admin from changing their own role if they are the one making the request
  // This is a safety measure. Admins should not accidentally demote themselves.
  // Another admin would be needed to change their role.
  if (req.user) {
    const adminPerformingAction = req.user as AppUser; // Changed User to AppUser
    if (adminPerformingAction.id === userId && adminPerformingAction.role === 'admin' && newRole !== 'admin') {
      res.status(403).json({ error: 'Admins cannot change their own role to a non-admin role via this endpoint.' });
      return;
    }
  }


  try {
    const { rows: updatedUsers, rowCount } = await query(
      `UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 RETURNING ${accountColumns}`,
      [newRole, userId]
    );

    if (rowCount === 0) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    res.json(accountDetails(updatedUsers[0]));
    return;
  } catch (error) {
    console.error('Error updating role for user %s:', userId, error);
    res.status(500).json({ error: 'Failed to update user role.' });
    return;
  }
};

export const removeUser = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params; // User ID to delete

  if (typeof userId !== 'string' || !userId) {
    res.status(400).json({ error: 'User ID parameter is missing.' });
    return;
  }

  // Prevent admin from removing themselves using this endpoint
  if (req.user) {
    const adminPerformingAction = req.user as AppUser; // Changed User to AppUser
    if (adminPerformingAction.id === userId) {
      res.status(400).json({ error: 'Admin cannot remove themselves using this endpoint. Use profile deletion for your own account.' });
      return;
    }
  }

  try {
    if (!await deleteAccount(userId)) {
      res.status(404).json({ error: 'User not found or already deleted.' });
      return;
    }
    res.status(200).json({ message: `User ${userId} deleted. Media cleanup has been queued.` });
  } catch (error) {
    console.error('Error deleting user:', error);
    res.status(500).json({ error: 'Failed to delete user and their associated data due to an internal error.' });
  }
};

export const setUserLimits = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  const {
    max_messages_per_month,
    max_reactions_per_month,
    max_reactions_per_message,
    last_usage_reset_date,
    moderate_images,
    moderate_videos
  } = req.body;

  if (process.env.NODE_ENV === 'development') {
    log('[setUserLimits] incoming body for user %s:', userId, req.body);
  } else {
    log('[setUserLimits] request for user %s', userId);
  }

  // Basic validation
  if (max_messages_per_month !== undefined && max_messages_per_month !== null && typeof max_messages_per_month !== 'number') {
    res.status(400).json({ error: 'Invalid max_messages_per_month, must be a number or null.' });
    return;
  }
  if (max_reactions_per_month !== undefined && max_reactions_per_month !== null && typeof max_reactions_per_month !== 'number') {
    res.status(400).json({ error: 'Invalid max_reactions_per_month, must be a number or null.' });
    return;
  }
  if (max_reactions_per_message !== undefined && max_reactions_per_message !== null && typeof max_reactions_per_message !== 'number') {
    res.status(400).json({ error: 'Invalid max_reactions_per_message, must be a number or null.' });
    return;
  }
  if (moderate_images !== undefined && typeof moderate_images !== 'boolean') {
    res.status(400).json({ error: 'Invalid moderate_images value, must be boolean.' });
    return;
  }
  if (moderate_videos !== undefined && typeof moderate_videos !== 'boolean') {
    res.status(400).json({ error: 'Invalid moderate_videos value, must be boolean.' });
    return;
  }

  // Validate last_usage_reset_date (if provided and not null)
  if (last_usage_reset_date !== undefined && last_usage_reset_date !== null) {
    if (typeof last_usage_reset_date !== 'string' || isNaN(new Date(last_usage_reset_date).getTime())) {
      res.status(400).json({ error: 'Invalid last_usage_reset_date format. Please use a valid ISO date string or null.' });
      return;
    }
  }

  try {
    const fieldsToUpdate: string[] = [];
    const values: any[] = [];
    let queryParamIndex = 1;

    // For nullable fields, explicitly allow null to unset the limit
    if (Object.prototype.hasOwnProperty.call(req.body, 'max_messages_per_month')) {
      fieldsToUpdate.push(`max_messages_per_month = $${queryParamIndex++}`);
      values.push(max_messages_per_month);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'max_reactions_per_month')) {
      fieldsToUpdate.push(`max_reactions_per_month = $${queryParamIndex++}`);
      values.push(max_reactions_per_month);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'max_reactions_per_message')) {
      fieldsToUpdate.push(`max_reactions_per_message = $${queryParamIndex++}`);
      values.push(max_reactions_per_message);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'moderate_images')) {
      fieldsToUpdate.push(`moderate_images = $${queryParamIndex++}`);
      values.push(moderate_images);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'moderate_videos')) {
      fieldsToUpdate.push(`moderate_videos = $${queryParamIndex++}`);
      values.push(moderate_videos);
    }

    // Add last_usage_reset_date to update if provided
    if (Object.prototype.hasOwnProperty.call(req.body, 'last_usage_reset_date')) {
      if (last_usage_reset_date === null) {
        fieldsToUpdate.push(`last_usage_reset_date = $${queryParamIndex++}`);
        values.push(null);
      } else if (typeof last_usage_reset_date === 'string') { // Validation ensures it's a valid date string here
        fieldsToUpdate.push(`last_usage_reset_date = $${queryParamIndex++}`);
        values.push(last_usage_reset_date);
      }
      // No need for an else here as validation should have caught invalid non-null strings
    }

    // Check if any fields are being updated AFTER potentially adding last_usage_reset_date
    if (fieldsToUpdate.length === 0) {
      res.status(400).json({ error: 'No limit fields provided for update. To unset a limit, pass null.' });
      return;
    }

    if ([max_messages_per_month, max_reactions_per_month, max_reactions_per_message, last_usage_reset_date]
      .some(value => value !== undefined)) {
      fieldsToUpdate.push("plan_id = 'custom'");
    }
    fieldsToUpdate.push(`updated_at = NOW()`); // Also update the updated_at timestamp

    values.push(userId);
    const updateUserQuery = `UPDATE users SET ${fieldsToUpdate.join(', ')} WHERE id = $${queryParamIndex} RETURNING *;`;

    if (process.env.NODE_ENV === 'development') {
      log('[setUserLimits] query:', updateUserQuery, 'params:', values);
    }

    const { rows, rowCount } = await query(updateUserQuery, values);
    if (process.env.NODE_ENV === 'development') {
      log('[setUserLimits] affected rows:', rowCount);
    }
    if (rows.length === 0) {
      res.status(404).json({ error: 'User not found or update failed.' });
      return;
    }
    // Preserve the legacy field names without exposing policy receipts.
    const { signup_agreements: _privateReceipts, ...updatedUser } = rows[0] as AppUser;
    if (process.env.NODE_ENV === 'development') {
      log('[setUserLimits] updated user:', updatedUser);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'max_reactions_per_message')) {
      await query('UPDATE messages SET max_reactions_allowed = $1 WHERE senderid = $2 AND special_occasion_reactions_used IS NULL', [req.body.max_reactions_per_message, userId]);
    }

    res.status(200).json({ message: 'User limits updated successfully.', user: updatedUser });
    // No explicit return needed here as it's the end of the try block and function.
  } catch (error) {
    console.error('Error setting user limits:', error);
    res.status(500).json({ error: 'Failed to set user limits.' });
    return;
  }
};

export const getUserDetails = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  try {
    const selectQuery = `SELECT ${accountColumns} FROM users WHERE id = $1`;
    const { rows } = await query(selectQuery, [userId]);

    if (rows.length === 0) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    res.status(200).json(accountDetails(rows[0]));
    return;
  } catch (error) {
    console.error('Error getting user details:', error);
    res.status(500).json({ error: 'Failed to get user details.' });
    return;
  }
};

export const getModerationSummary = async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await query(
      `SELECT u.id,
              u.email,
              u.name,
              COALESCE(m.msg_count, 0) AS messages_pending,
              COALESCE(r.react_count, 0) AS reactions_pending,
              COALESCE(m.msg_count, 0) + COALESCE(r.react_count, 0) AS pending_manual_reviews
       FROM users u
       LEFT JOIN (
         SELECT senderid AS user_id, COUNT(*) AS msg_count
         FROM messages
         WHERE moderation_status = 'manual_review'
         GROUP BY senderid
       ) m ON m.user_id = u.id
       LEFT JOIN (
         SELECT m.senderid AS user_id, COUNT(*) AS react_count
         FROM reactions r
         JOIN messages m ON r.messageid = m.id
         WHERE r.moderation_status = 'manual_review'
         GROUP BY m.senderid
       ) r ON r.user_id = u.id
       ORDER BY u.created_at DESC`
    );
    res.json(rows);
    return;
  } catch (error) {
    console.error('Error fetching moderation summary:', error);
    res.status(500).json({ error: 'Failed to fetch moderation summary.' });
    return;
  }
};

export const getUserPendingModeration = async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.params;
  try {
    const { rows: msgRows } = await query(
      `SELECT id, COALESCE(original_imageurl, imageurl) AS url
       FROM messages
       WHERE senderid = $1 AND moderation_status = 'manual_review'`,
      [userId]
    );

    const { rows: reactionRows } = await query(
      `SELECT r.id, COALESCE(r.original_videourl, r.videourl) AS url
       FROM reactions r
       JOIN messages m ON r.messageid = m.id
       WHERE m.senderid = $1 AND r.moderation_status = 'manual_review'`,
      [userId]
    );

    const toPublicId = (url: string | null) => {
      if (!url) return null;
      const extracted = extractPublicIdAndResourceType(url);
      return extracted ? extracted.public_id : null;
    };

    const messages = msgRows.map(row => ({ id: row.id, publicId: toPublicId(row.url) }));
    const reactions = reactionRows.map(row => ({ id: row.id, publicId: toPublicId(row.url) }));

    res.json({ messages, reactions });
    return;
  } catch (error) {
    console.error('Error fetching pending moderation for user %s:', userId, error);
    res.status(500).json({ error: 'Failed to fetch pending moderation items.' });
    return;
  }
};
