import passport from 'passport';
import { BASE_PLANS, FIXED_RESET_DATE } from '../plans';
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
      const google_id = profile.id;
      const email     = profile.emails?.[0]?.value!;
      const name      = profile.displayName!;
      const picture   = profile.photos?.[0]?.value!;

      // 1) Try to find existing user
      const { rows: existingUsers } = await query(
        `SELECT * FROM users WHERE google_id = $1`,
        [google_id]
      );

      if (existingUsers.length > 0) {
        // Existing user found, update last_login
        const { rows: updatedUsers } = await query(
          `UPDATE users SET last_login = NOW() WHERE google_id = $1 RETURNING *`,
          [google_id]
        );
        return done(null, updatedUsers[0] as AppUser); // Changed User to AppUser
      }

      // 2) Insert new user with role 'guest' and last_login and default limits
      const newUserResult = await query(
        `INSERT INTO users (
           google_id, email, name, picture, role, plan_id, last_login,
           max_messages_per_month, current_messages_this_month,
           max_reactions_per_month, reactions_received_this_month,
           max_reactions_per_message, last_usage_reset_date,
           moderate_images, moderate_videos
         )
         VALUES ($1, $2, $3, $4, 'guest', 'free', NOW(), $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          google_id, email, name, picture,
          BASE_PLANS.free.messages,
          0,    // current_messages_this_month
          BASE_PLANS.free.reactions,
          0,    // current_reactions_this_month
          BASE_PLANS.free.perMessage,
          FIXED_RESET_DATE,
          true, // moderate_images default for guests
          true  // moderate_videos default for guests
        ]
      );

      return done(null, newUserResult.rows[0] as AppUser); // Changed User to AppUser
    } catch (err) {
      return done(err as Error, undefined);
    }
  }
));

export default passport;
