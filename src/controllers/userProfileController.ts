import { Request, Response } from 'express';
import { query } from '../config/database.config';
import { policyReview } from '../utils/agreements';
import { accountDetails, AppUser } from '../entity/User';
import { deleteAccount } from '../utils/deleteAccount';

export const getMyProfile = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  const user = req.user as AppUser;
  const review = await policyReview(user);
  res.json({ ...accountDetails(user), ...(review && { policyReview: review }) });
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

  // Only administrators may change a plan, its limits, or its usage reset date.
  const body = req.body ?? {};
  const fields = Object.keys(body);
  if (!fields.length || fields.some(key =>
    !['moderateImages', 'moderateVideos'].includes(key) || typeof body[key] !== 'boolean'
  )) {
    res.status(400).json({ error: 'Only moderation preferences can be edited here.' });
    return;
  }

  try {
    const { rows } = await query(
      'UPDATE users SET moderate_images = COALESCE($1, moderate_images), ' +
      'moderate_videos = COALESCE($2, moderate_videos), updated_at = CURRENT_TIMESTAMP ' +
      'WHERE id = $3 RETURNING *',
      [body.moderateImages ?? null, body.moderateVideos ?? null, (req.user as AppUser).id]
    );

    if (!rows.length) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }
    res.json(accountDetails(rows[0] as AppUser));
  } catch (error) {
    console.error('Error updating user profile:', error);
    res.status(500).json({ error: 'Failed to update user profile.' });
  }
};
