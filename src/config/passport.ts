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
      return done(null, await googleAccount({
        google_id: profile.id, email: profile.emails?.[0]?.value!,
        authority: googleEmailAuthority(profile),
        name: profile.displayName, picture: profile.photos?.[0]?.value,
      }));
    } catch (err) {
      return done(err as Error, undefined);
    }
  }
));

export default passport;
