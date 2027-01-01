// import { Router } from 'express';
// import passport from 'passport';
// import { googleCallback, getCurrentUser } from '../controllers/authController';
// import { requireAuth } from '../middlewares/middleware';

// const router = Router();

// router.get(
//   '/google',
//   passport.authenticate('google', { scope: ['profile', 'email'] })
// );

// router.get(
//   '/google/callback',
//   passport.authenticate('google', { session: false, failureRedirect: '/login' }),
//   googleCallback
// );

// router.get('/me', requireAuth, getCurrentUser);

// export default router;

import { Router } from 'express';
import passport from 'passport';
import { agreements, googleCallback, getCurrentUser, logout, prepareSignup, signup, signupPreferences, subscriptionAgreement } from '../controllers/authController';
import { requireAuth, requireSession, setOAuthStateCookie, verifyOAuthState } from '../middlewares/middleware';
import { emailPreferences } from '../email/routes';
import { emailInvitation } from '../email/invitation';

const router = Router();

router.get('/google', setOAuthStateCookie, (req: any, res, next) => {
  const state = req.oauthState as string;
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    state,
  })(req, res, next);
});

router.get(
  '/google/callback',
  verifyOAuthState,
  passport.authenticate('google', {
    session: false,
    failureRedirect: `${process.env.FRONTEND_URL}/login`
  }),
  googleCallback
);
//@ts-ignore
router.get('/me', requireAuth, getCurrentUser);

router.post('/logout', logout);
router.route('/signup').get(signup).post(signup).delete(signup);
router.route('/signup/prepare').get(prepareSignup).post(prepareSignup);
router.get('/signup/preferences', signupPreferences);
router.route('/email-preferences').get(requireSession, emailPreferences).put(requireSession, emailPreferences);
router.route('/email-invitation').get(requireSession, emailInvitation).post(requireSession, emailInvitation);
router.route('/agreements').get(requireSession, agreements).post(requireSession, agreements);
router.route('/subscription-agreement')
  .get(requireAuth, subscriptionAgreement)
  .post(requireAuth, subscriptionAgreement);

export default router;
