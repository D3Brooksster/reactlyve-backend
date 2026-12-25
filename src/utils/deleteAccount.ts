import { inTransaction } from './transaction';
import { queueMediaDeletion } from '../jobs/mediaCleanup';

// The inactivity check is repeated while holding the user lock. A login between
// the scheduled scan and this transaction must cancel the deletion.
export async function deleteAccount(userId: string, inactiveBefore?: Date): Promise<boolean> {
  return inTransaction(async client => {
    const { rows: [user] } = await client.query(
      `SELECT picture FROM users WHERE id = $1
       AND ($2::timestamptz IS NULL OR COALESCE(last_login, created_at) < $2)
       FOR UPDATE`,
      [userId, inactiveBefore ?? null]
    );
    if (!user) return false;

    const { rows: messages } = await client.query(
      'SELECT id FROM messages WHERE senderid = $1 ORDER BY id FOR UPDATE', [userId]
    );
    const messageIds = messages.map(row => row.id);
    const { rows: reactions } = await client.query(
      'SELECT id FROM reactions WHERE messageid = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [messageIds]
    );
    const replies = await client.query(
      'DELETE FROM replies WHERE reactionid = ANY($1::uuid[]) RETURNING mediaurl',
      [reactions.map(row => row.id)]
    );
    const deletedReactions = await client.query(
      'DELETE FROM reactions WHERE messageid = ANY($1::uuid[]) RETURNING videourl, original_videourl',
      [messageIds]
    );
    const deletedMessages = await client.query(
      'DELETE FROM messages WHERE senderid = $1 RETURNING imageurl, original_imageurl', [userId]
    );
    const deletedUser = await client.query('DELETE FROM users WHERE id = $1', [userId]);
    if (deletedUser.rowCount !== 1) throw new Error('Account removal failed');

    await queueMediaDeletion(client, [
      user.picture,
      ...deletedMessages.rows.flatMap(row => [row.imageurl, row.original_imageurl]),
      ...deletedReactions.rows.flatMap(row => [row.videourl, row.original_videourl]),
      ...replies.rows.map(row => row.mediaurl)
    ]);
    return true;
  });
}
