import passport from 'passport';
import { googleAccount } from '../utils/signup';
import { googleEmailAuthority } from '../utils/googleEmail';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import { query } from './database.config';
import { AppUser } from '../entity/User'; // Changed User to AppUser

// Serialize (store user ID in session)
passport.serializeUser<any, any>((user: AppUser, done) => {
  // @ts-ignore
  done(null, user.id);
});

// Deserialize (fetch full user from DB)
passport.deserializeUser(async (id: string, done) => {
  try {
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [id]);
    done(null, rows[0] as AppUser); // Changed User to AppUser
  } catch (err) {
    done(err, null);
  }
});

passport.use(new GoogleStrategy(
  {
    clientID:     process.env.GOOGLE_CLIENT_ID!,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    callbackURL:  process.env.GOOGLE_CALLBACK_URL!,
  },
  async (accessToken, refreshToken, profile, done) => {
    try {
      const authority = googleEmailAuthority(profile);
      const account = await googleAccount({
        google_id: profile.id, email: profile.emails?.[0]?.value!,
        authority,
        name: profile.displayName, picture: profile.photos?.[0]?.value,
      });
      // Existing accounts keep their stored address, which may no longer
      // match Google's. Pass evidence for this login only, never via the UI.
      const matchedGoogle = !('pendingSignup' in account) &&
        account.google_id === profile.id && account.email === profile.emails?.[0]?.value;
      return done(null, account, { matchedGoogle, verifiedGoogle: !!authority && matchedGoogle });
    } catch (err) {
      return done(err as Error, undefined);
    }
  }
));

export default passport;
