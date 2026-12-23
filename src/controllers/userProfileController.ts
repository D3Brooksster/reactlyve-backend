import { Request, Response } from 'express';
import { query } from '../config/database.config';
import { AppUser } from '../entity/User'; // Changed User to AppUser
import { deleteAccount } from '../utils/deleteAccount';

export const getMyProfile = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  const user = req.user as AppUser; // Changed User to AppUser

  // Extract user details from req.user and map to camelCase for the response
  res.json({
    id: user.id,
    name: user.name,
    email: user.email,
    picture: user.picture,
    googleId: user.google_id, // Map google_id to googleId
    lastLogin: user.last_login ? new Date(user.last_login).toISOString() : null, // Map last_login to lastLogin
    role: user.role,
    createdAt: user.created_at ? new Date(user.created_at).toISOString() : null, // Map created_at to createdAt
    updatedAt: user.updated_at ? new Date(user.updated_at).toISOString() : null, // Map updated_at to updatedAt
    blocked: user.blocked,
    // New limit and usage fields
    maxMessagesPerMonth: user.max_messages_per_month ?? null,
    currentMessagesThisMonth: user.current_messages_this_month ?? null, // For messages sent by user
    maxReactionsPerMonth: user.max_reactions_per_month ?? null, // Max reactions user's messages can receive
    reactionsReceivedThisMonth: user.reactions_received_this_month ?? 0, // Reactions received by user's messages
    lastUsageResetDate: user.last_usage_reset_date ? new Date(user.last_usage_reset_date).toISOString() : null,
    maxReactionsPerMessage: user.max_reactions_per_message ?? null, // Max reactions per message for messages sent by user
    moderateImages: user.moderate_images ?? false,
    moderateVideos: user.moderate_videos ?? false
  });
  return;
};

export const deleteMyAccount = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated or user ID missing' });
    return;
  }

  try {
    const deleted = await deleteAccount((req.user as AppUser).id);
    if (!deleted) {
      res.status(404).json({ error: 'User not found or already deleted.' });
      return;
    }
    res.status(200).json({ message: 'Account deleted successfully. Media cleanup has been queued.' });
  } catch (error) {
    console.error('Error deleting account:', error);
    res.status(500).json({ error: 'Failed to delete account. An internal error occurred.' });
  }
};

export const updateMyProfile = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const userId = (req.user as AppUser).id;
  const { lastUsageResetDate, moderateImages, moderateVideos } = req.body;

  if (process.env.NODE_ENV === 'development') {
    console.log('[updateMyProfile] incoming body for user %s:', userId, req.body);
  }

  try {
    const fields: string[] = [];
    const params: any[] = [];
    let idx = 1;
    if (lastUsageResetDate) {
      fields.push(`last_usage_reset_date = $${idx++}`);
      params.push(lastUsageResetDate);
    }
    if (typeof moderateImages === 'boolean') {
      fields.push(`moderate_images = $${idx++}`);
      params.push(moderateImages);
    }
    if (typeof moderateVideos === 'boolean') {
      fields.push(`moderate_videos = $${idx++}`);
      params.push(moderateVideos);
    }
    if (fields.length === 0) {
      res.status(400).json({ error: 'No valid fields provided' });
      return;
    }
    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    params.push(userId);

    const updateQuery = `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *;`;

    if (process.env.NODE_ENV === 'development') {
      console.log('[updateMyProfile] query:', updateQuery, 'params:', params);
    }

    const { rows: updatedUsers, rowCount } = await query(updateQuery, params);
    if (process.env.NODE_ENV === 'development') {
      console.log('[updateMyProfile] affected rows:', rowCount);
    }

    if (updatedUsers.length === 0) {
      // This case should ideally not happen if req.user.id is valid and comes from an authenticated session
      res.status(404).json({ error: 'User not found or no update was performed.' });
      return;
    }

    const updatedUser = updatedUsers[0] as AppUser;

    if (process.env.NODE_ENV === 'development') {
      console.log('[updateMyProfile] updated user:', updatedUser);
    }

    // Respond with the updated user profile, similar to getMyProfile
    res.json({
      id: updatedUser.id,
      name: updatedUser.name,
      email: updatedUser.email,
      picture: updatedUser.picture,
      googleId: updatedUser.google_id,
      lastLogin: updatedUser.last_login ? new Date(updatedUser.last_login).toISOString() : null,
      role: updatedUser.role,
      createdAt: updatedUser.created_at ? new Date(updatedUser.created_at).toISOString() : null,
      updatedAt: updatedUser.updated_at ? new Date(updatedUser.updated_at).toISOString() : null,
      blocked: updatedUser.blocked,
      maxMessagesPerMonth: updatedUser.max_messages_per_month ?? null,
      currentMessagesThisMonth: updatedUser.current_messages_this_month ?? null,
      maxReactionsPerMonth: updatedUser.max_reactions_per_month ?? null,
      reactionsReceivedThisMonth: updatedUser.reactions_received_this_month ?? 0,
      lastUsageResetDate: updatedUser.last_usage_reset_date ? new Date(updatedUser.last_usage_reset_date).toISOString() : null,
      maxReactionsPerMessage: updatedUser.max_reactions_per_message ?? null,
      moderateImages: updatedUser.moderate_images ?? false,
      moderateVideos: updatedUser.moderate_videos ?? false
    });

  } catch (error) {
    console.error('Error updating user profile:', error);
    // Check for specific database errors if needed, e.g., invalid date format
    if (error instanceof Error && error.message.includes("invalid input syntax for type timestamp")) {
        res.status(400).json({ error: 'Invalid date format for lastUsageResetDate. Please use a valid ISO 8601 date format.' });
    } else {
        res.status(500).json({ error: 'Failed to update user profile' });
    }
  }
};