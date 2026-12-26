// src/routes/userProfileRoutes.ts
import { Router } from 'express';
import { getMyProfile, deleteMyAccount, updateMyProfile } from '../controllers/userProfileController';
import { requireAuth, requireSession } from '../middlewares/middleware';

const router = Router();


// @route   GET /api/profile/me
// @desc    Get current user's profile
// @access  Private
router.get('/me', requireSession, getMyProfile);

// @route   DELETE /api/profile/me
// @desc    Delete current user's account
// @access  Private
router.delete('/me', requireSession, deleteMyAccount);

// @route   PUT /api/profile/me
// @desc    Update current user's moderation preferences
// @access  Private
router.put('/me', requireAuth, updateMyProfile);

export default router;
