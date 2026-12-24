import { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { persistUpload } from '../utils/persistUpload';
import { queueMediaDeletion } from '../jobs/mediaCleanup';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { query } from '../config/database.config';
import { inTransaction } from '../utils/transaction';
import crypto from 'crypto';
import "dotenv/config";
import { AppUser } from '../entity/User'; // Changed User to AppUser
import {
  deleteFromCloudinary,
  uploadToCloudinarymedia,
  uploadVideoToCloudinary,
  generateDownloadUrl
} from '../utils/cloudinaryUtils';
// Import path changed for uploadToCloudinarymedia and uploadVideoToCloudinary

// AuthenticatedRequest interface removed, relying on global Express.Request augmentation

// Cloudinary setup - Kept for other functions that might directly use 'cloudinary' object
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'];
    allowed.includes(file.mimetype) ? cb(null, true) : cb(new Error('Invalid file type'));
  }
}).single('media');

// === Helpers ===
class WriteRejected extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function needsUsageReset(lastReset: Date | string | null | undefined, now = new Date()): boolean {
  if (!lastReset) return true;
  const last = new Date(lastReset);
  return isNaN(last.getTime()) || last < new Date(now.getFullYear(), now.getMonth(), 1);
}

async function markMessageReplied(client: PoolClient, messageId: string) {
  const parent = await client.query('UPDATE messages SET isreply = true WHERE id = $1', [messageId]);
  if (parent.rowCount !== 1) throw new WriteRejected(404, 'Message not found');
}

const generateShareableLink = (id = crypto.randomBytes(8).toString('hex')) => {
  return { link: `${process.env.FRONTEND_URL || ''}/m/${id}`, id };
};

// Older messages have only a URL. Keep their lookup working, but don't
// expose a revoked URL marker as a shareable link in message responses.
const visibleShareableLink = (url: string | null) =>
  url?.startsWith('revoked:') ? null : url;

const legacyShareableUrl = (linkId: string) => `${process.env.FRONTEND_URL}/m/${linkId}`;

const sanitizeTitle = (title: string): string =>
  title
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_]/g, '')
    .slice(0, 20);

const formatTimestamp = (date: Date): string => {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${pad(date.getDate())}${pad(date.getMonth() + 1)}${date.getFullYear()}-${pad(date.getHours())}${pad(date.getMinutes())}`;
};

const buildFilename = (
  messageTitle: string,
  responder: string | null,
  type: 'message' | 'reaction' | 'reply',
  createdAt: Date,
  url: string
) => {
  let ext = '';
  try {
    const pathname = new URL(url).pathname;
    const dot = pathname.lastIndexOf('.');
    if (dot !== -1) ext = pathname.substring(dot + 1);
  } catch {
    ext = '';
  }
  const titlePart = sanitizeTitle(messageTitle);
  const responderPart = responder ? `-${responder}` : '';
  return `Reactlyve-${titlePart}${responderPart}-${type}-${formatTimestamp(createdAt)}${ext ? '.' + ext : ''}`;
};

const uploadVideoToCloudinaryWithRetry = async (
  buffer: Buffer,
  size: number,
  folder: string,
  options: Record<string, any>,
  retries = 1
) => {
  try {
    if (process.env.NODE_ENV === 'development') {
      console.log('[uploadVideoToCloudinaryWithRetry] Attempting upload');
    }
    return await uploadVideoToCloudinary(buffer, size, folder, options);
  } catch (err: any) {
    if (retries > 0 && err && err.http_code === 499) {
      console.warn('[uploadVideoToCloudinaryWithRetry] Timeout, retrying upload');
      return await uploadVideoToCloudinary(buffer, size, folder, options);
    }
    console.error('[uploadVideoToCloudinaryWithRetry] Upload failed:', err);
    throw err;
  }
};

const explicitWithRetry = async (
  publicId: string,
  options: Record<string, any>,
  retries = 3,
  delayMs = 2000
) => {
  try {
    return await cloudinary.uploader.explicit(publicId, options);
  } catch (err: any) {
    if (
      err &&
      (err.http_code === 404 || err.http_code >= 500 || err.http_code === 409 || err.http_code === 423) &&
      retries > 0
    ) {
      if (process.env.NODE_ENV === 'development') {
        console.warn(
          `[explicitWithRetry] ${err.message || 'Error'} (code ${err.http_code}), retrying in ${delayMs}ms...`
        );
      }
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return explicitWithRetry(publicId, options, retries - 1, delayMs);
    }
    throw err;
  }
};

// === Controllers ===
export const sendMessage = (req: Request, res: Response) => {
  upload(req, res, async (err) => {
    if (err) {
      res.status(err instanceof multer.MulterError ? 400 : 500).json({ error: err.message });
      return;
    }

    // New Role-Based Authorization Check
    if (!req.user) { 
      // Should be caught by requireAuth, but as a safeguard or if requireAuth is somehow bypassed.
      res.status(401).json({ error: 'Authentication required to send messages.' });
      return;
    }

    const user = req.user as AppUser; // Assert type to access role

    try {
      // Avoid an unnecessary upload for a known full quota. The final decision
      // is made from the locked database row, not this request snapshot.
      if (!needsUsageReset(user.last_usage_reset_date) && user.max_messages_per_month != null &&
          user.max_messages_per_month >= 0 && (user.current_messages_this_month ?? 0) >= user.max_messages_per_month) {
        res.status(403).json({ error: 'Message limit reached for this month.' });
        return;
      }

      const { content, passcode, reaction_length } = req.body; // Extract reaction_length
      const senderId = user.id; // Use user.id from the asserted user

      // Validate reaction_length
      let validatedReactionLength = 15; // Default value
      if (reaction_length !== undefined) {
        const parsedReactionLength = parseInt(reaction_length as string, 10);
        if (!isNaN(parsedReactionLength) && parsedReactionLength >= 10 && parsedReactionLength <= 30) {
          validatedReactionLength = parsedReactionLength;
        }
        // Optional: else if (sendErrorOnInvalid) res.status(400).json({ error: 'Invalid reaction_length' }); return;
      }

      if (!content) {
        res.status(400).json({ error: 'Message content is required' });
        return;
      }

      let mediaUrl: string | null = null;
      let mediaType: string | null = null;
      let moderationStatus = 'not_required';
      let moderationDetails: string | null = null;
      let originalUrl: string | null = null;

      if (req.file) {
        mediaType = req.file.mimetype.startsWith('image/') ? 'image' : 'video';
        if (process.env.NODE_ENV === 'development') {
          console.log(`[Moderation] Uploading ${mediaType} with moderation:`, mediaType === 'video' ? user.moderate_videos : user.moderate_images);
        }

        if (mediaType === 'video') {
          const uploadResult = await uploadVideoToCloudinaryWithRetry(
            req.file.buffer,
            req.file.size,
            'messages',
            user.moderate_videos ? { moderation: 'aws_rek_video' } : {}
          );
          mediaUrl = uploadResult.secure_url;
          originalUrl = mediaUrl;
          if (user.moderate_videos && uploadResult.moderation) {
            const mod = Array.isArray(uploadResult.moderation)
              ? uploadResult.moderation[0]
              : uploadResult.moderation;
            if (typeof mod === 'object') {
              moderationStatus = mod.status || 'pending';
            } else if (typeof mod === 'string') {
              moderationStatus = mod;
            }
            moderationDetails = JSON.stringify(mod);
            if (process.env.NODE_ENV === 'development') {
              console.log(`[Moderation] Video moderation result:`, mod);
            }
          } else if (user.moderate_videos) {
            moderationStatus = 'pending';
            if (process.env.NODE_ENV === 'development') {
              console.log('[Moderation] Video moderation pending');
            }
          }
        } else {
          const imgResult = await uploadToCloudinarymedia(
            req.file.buffer,
            'image',
            user.moderate_images ? { moderation: 'aws_rek' } : {}
          );
          mediaUrl = imgResult.secure_url;
          originalUrl = mediaUrl;
          if (user.moderate_images && imgResult.moderation) {
            const mod = Array.isArray(imgResult.moderation)
              ? imgResult.moderation[0]
              : imgResult.moderation;
            if (typeof mod === 'object') {
              moderationStatus = mod.status || 'pending';
            } else if (typeof mod === 'string') {
              moderationStatus = mod;
            }
            moderationDetails = JSON.stringify(mod);
            if (process.env.NODE_ENV === 'development') {
              console.log(`[Moderation] Image moderation result:`, mod);
            }
          } else if (user.moderate_images) {
            moderationStatus = 'pending';
            if (process.env.NODE_ENV === 'development') {
              console.log('[Moderation] Image moderation pending');
            }
          }
        }
      }

      const onetime = req.body.onetime === 'true' || req.body.onetime === true;
      const { link: shareableLink, id: linkId } = generateShareableLink();
      const mediaSize = req.file ? req.file.size : null;

      const message = await persistUpload(mediaUrl, async client => {
        // A second send can finish during the upload. Re-read the shared
        // counters under the same lock that reaction initialization uses.
        const { rows: [sender] } = await client.query(
          `SELECT current_messages_this_month, max_messages_per_month, last_usage_reset_date,
                  max_reactions_per_message FROM users WHERE id = $1 FOR UPDATE`,
          [senderId]
        );
        if (!sender) throw new WriteRejected(404, 'Sender not found');
        // PostgreSQL NOW() can predate a month change while waiting for this lock.
        const checkedAt = new Date();
        const reset = needsUsageReset(sender.last_usage_reset_date, checkedAt);
        const current = reset ? 0 : Number(sender.current_messages_this_month ?? 0);
        const limit = sender.max_messages_per_month;
        if (limit != null && limit >= 0 && current >= limit) {
          throw new WriteRejected(403, 'Message limit reached for this month.');
        }

        const { rows: [created] } = await client.query(
          `INSERT INTO messages (senderid, content, imageurl, passcode, shareablelink, mediatype, reaction_length,
                                media_size, max_reactions_allowed, moderation_status, moderation_details, original_imageurl)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
          [senderId, content, mediaUrl, passcode || null, shareableLink, mediaType, validatedReactionLength,
           mediaSize, sender.max_reactions_per_message ?? null, moderationStatus, moderationDetails, originalUrl]
        );
        if (!created?.id) throw new Error('Message insert returned no ID');

        const link = await client.query(
          `INSERT INTO message_links (message_id, link_id, passcode, onetime)
           VALUES ($1, $2, $3, $4)`,
          [created.id, linkId, passcode || null, onetime]
        );
        if (link.rowCount !== 1) throw new Error('Message link insert failed');
        const usage = await client.query(
          `UPDATE users SET current_messages_this_month = $2,
             reactions_received_this_month = CASE WHEN $3 THEN 0 ELSE reactions_received_this_month END,
             last_usage_reset_date = CASE WHEN $3 THEN $4 ELSE last_usage_reset_date END
           WHERE id = $1`,
          [senderId, current + 1, reset, checkedAt]
        );
        if (usage.rowCount !== 1) throw new Error('Message quota update failed');
        return created;
      }, async created => {
        const saved = await query('SELECT 1 FROM messages WHERE id = $1 AND shareablelink = $2', [created.id, shareableLink]);
        return saved.rows.length > 0;
      });

      res.status(201).json({
        id: message.id,
        senderId: message.senderid,
        content: message.content,
        imageUrl: message.imageurl,
        mediaType: message.mediatype,
        mediaSize: message.media_size,
        shareableLink: message.shareablelink,
        onetime,
        reactionLength: message.reaction_length,
        maxReactionsAllowed: message.max_reactions_allowed, // Include new field in response
        createdAt: new Date(message.createdat).toISOString(),
        updatedAt: new Date(message.updatedat).toISOString()
      });
      return;

    } catch (error) {
      if (error instanceof WriteRejected) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      console.error('Error sending message:', error);
      res.status(500).json({ error: 'Failed to send message' });
      return;
    }
  });
};

export const getAllMessages = async (req: Request, res: Response): Promise<void> => {
      try {
        if (!req.user) {
            // This should ideally not be reached if requireAuth is effective.
            res.status(401).json({ error: 'User not authenticated for getAllMessages.' });
            return;
        }
        const user = req.user as AppUser; // Changed User to AppUser
        const senderId = user.id; // Use asserted user
    
        const page = parseInt(req.query.page as string) || 1;
        const limit = parseInt(req.query.limit as string) || 20;
        const offset = (page - 1) * limit;
    
        // Fetch counts
        const countResult = await query('SELECT COUNT(*) FROM messages WHERE senderid = $1', [senderId]);
        const totalMessages = parseInt(countResult.rows[0]?.count || '0', 10);
    
        const viewedResult = await query('SELECT COUNT(*) FROM messages WHERE senderid = $1 AND viewed = true', [senderId]);
        const viewedMessages = parseInt(viewedResult.rows[0]?.count || '0', 10);
    
        const reactionResult = await query(
          `SELECT COUNT(*) FROM reactions r
           INNER JOIN messages m ON r.messageid = m.id
           WHERE m.senderid = $1`,
          [senderId]
        );
        const totalReactions = parseInt(reactionResult.rows[0]?.count || '0', 10);
    
        // Fetch messages
        const { rows: messages } = await query(
          `SELECT id, content, imageurl, shareablelink, passcode, viewed, createdat, updatedat, reaction_length, media_size, max_reactions_allowed
           FROM messages 
           WHERE senderid = $1 
           ORDER BY createdat DESC 
           LIMIT $2 OFFSET $3`,
          [senderId, limit, offset]
        );
    
        const messageIds = messages.map(msg => msg.id);
    
        // Fetch reactions for those messages
        let reactionMap: Record<string, any[]> = {};
    
        if (messageIds.length > 0) {
          const { rows: reactions } = await query(
            `SELECT id, messageid, name, createdat
             FROM reactions
             WHERE messageid = ANY($1::uuid[])`,
            [messageIds]
          );
    
          // Group reactions by messageId
          reactionMap = reactions.reduce((map, reaction) => {
            const msgId = reaction.messageid;
            if (!map[msgId]) map[msgId] = [];
            map[msgId].push({
              id: reaction.id,
              name: reaction.name,
              createdAt: new Date(reaction.createdat).toISOString()
            });
            return map;
          }, {} as Record<string, any[]>);
        }
    
        // Format messages with attached reactions
        const formattedMessages = messages.map(msg => {
          const reactions_used = (reactionMap[msg.id] || []).length;
          let reactions_remaining: number | null = null;

          if (msg.max_reactions_allowed !== null && msg.max_reactions_allowed !== undefined) {
            reactions_remaining = Math.max(0, msg.max_reactions_allowed - reactions_used);
          }

          return {
            ...msg,
            shareablelink: visibleShareableLink(msg.shareablelink),
            mediaSize: msg.media_size,
            reactions: reactionMap[msg.id] || [],
            reactions_used,
            reactions_remaining,
            createdAt: new Date(msg.createdat).toISOString(),
            updatedAt: new Date(msg.updatedat).toISOString()
          };
        });
    
        // Return final response
        res.status(200).json({
          messages: formattedMessages,
          pagination: {
            totalMessages,
            totalPages: Math.ceil(totalMessages / limit),
            currentPage: page,
            limit
          },
          stats: {
            totalMessages,
            viewedMessages,
            viewRate: totalMessages > 0
              ? ((viewedMessages / totalMessages) * 100).toFixed(2) + '%'
              : '0%',
            totalReactions,
            reactionRate: totalMessages > 0
              ? ((totalReactions / totalMessages) * 100).toFixed(2) + '%'
              : '0%'
          }
        });
        return;
    
      } catch (error) {
        console.error('Error getting all messages:', error);
        res.status(500).json({ error: 'Failed to get all messages' });
        return;
      }
    };

export const getMessageById = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (typeof id !== 'string' || !uuidRegex.test(id)) {
      res.status(400).json({ error: 'Invalid ID' });
      return;
    }

    const { rows: messageRows } = await query('SELECT * FROM messages WHERE id = $1', [id]);
    if (!messageRows.length) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    const message = messageRows[0];

    // Mark message as viewed asynchronously
    query('UPDATE messages SET viewed = true WHERE id = $1', [message.id]).catch(err => {
      console.error('Failed to mark message as viewed:', err);
    });

    const { rows: reactions } = await query('SELECT * FROM reactions WHERE messageid = $1 ORDER BY createdat ASC', [id]);

    const reactions_used = reactions.length;
    let reactions_remaining: number | null = null;

    if (message.max_reactions_allowed !== null && message.max_reactions_allowed !== undefined) {
      reactions_remaining = Math.max(0, message.max_reactions_allowed - reactions_used);
    }

    const reactionsWithReplies = await Promise.all(reactions.map(async reaction => {
      const { rows: replies } = await query('SELECT id, text, mediaurl, mediatype, thumbnailurl, duration, createdat FROM replies WHERE reactionid = $1', [reaction.id]);
      const reactionFilename = buildFilename(message.content, reaction.name || null, 'reaction', reaction.createdat, reaction.videourl);
      return {
        ...reaction,
        createdAt: new Date(reaction.createdat).toISOString(),
        updatedAt: new Date(reaction.updatedat).toISOString(),
        downloadUrl: generateDownloadUrl(reaction.videourl, reactionFilename),
        replies: replies.map(reply => {
          const replyFilename = buildFilename(message.content, reaction.name || null, 'reply', reply.createdat, reply.mediaurl);
          return {
            id: reply.id,
            text: reply.text,
            mediaUrl: reply.mediaurl,
            mediaType: reply.mediatype,
            thumbnailUrl: reply.thumbnailurl,
            duration: reply.duration,
            downloadUrl: generateDownloadUrl(reply.mediaurl, replyFilename),
            createdAt: new Date(reply.createdat).toISOString()
          };
        })
      };
    }));

    const messageFilename = message.imageurl
      ? buildFilename(message.content, null, 'message', message.createdat, message.imageurl)
      : null;

    res.status(200).json({
      ...message,
      shareablelink: visibleShareableLink(message.shareablelink),
      reaction_length: message.reaction_length, // Ensure reaction_length is in the response
      mediaSize: message.media_size,
      createdAt: new Date(message.createdat).toISOString(),
      updatedAt: new Date(message.updatedat).toISOString(),
      downloadUrl: message.imageurl && messageFilename ? generateDownloadUrl(message.imageurl, messageFilename) : undefined,
      reactions: reactionsWithReplies,
      reactions_used,
      reactions_remaining
    });
    return;

  } catch (error) {
    console.error('Error fetching message:', error);
    res.status(500).json({ error: 'Failed to get message' });
    return;
  }
};

// === Update Message ===
export const updateMessage = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { passcode, reaction_length } = req.body;

    if (!req.user) {
      res.status(401).json({ error: 'Authentication required to update messages.' });
      return;
    }

    const user = req.user as AppUser;

    // Fetch the message
    const messageResult = await query('SELECT * FROM messages WHERE id = $1', [id]);
    if (messageResult.rows.length === 0) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    const message = messageResult.rows[0];

    // Verify ownership
    if (message.senderid !== user.id) {
      res.status(403).json({ error: 'Forbidden: You can only update your own messages' });
      return;
    }

    // Validate reaction_length
    let validatedReactionLength: number | undefined;
    if (reaction_length !== undefined) {
      const parsedReactionLength = parseInt(reaction_length as string, 10);
      if (isNaN(parsedReactionLength) || parsedReactionLength < 10 || parsedReactionLength > 30) {
        res.status(400).json({ error: 'Invalid reaction_length. Must be an integer between 10 and 30.' });
        return;
      }
      validatedReactionLength = parsedReactionLength;
    }

    // Ensure at least one field is being updated
    if (passcode === undefined && validatedReactionLength === undefined) {
      res.status(400).json({ error: 'At least one field (passcode or reaction_length) must be provided for update.' });
      return;
    }

    // Prepare SQL query
    const updateFields: string[] = [];
    const queryParams: any[] = [];
    let paramIndex = 1;

    if (passcode !== undefined) {
      updateFields.push(`passcode = $${paramIndex++}`);
      queryParams.push(passcode === null ? null : passcode);
    }

    if (validatedReactionLength !== undefined) {
      updateFields.push(`reaction_length = $${paramIndex++}`);
      queryParams.push(validatedReactionLength);
    }

    if (updateFields.length === 0) {
      // This case should ideally be caught by the check above, but as a safeguard:
      res.status(400).json({ error: 'No valid fields provided for update.' });
      return;
    }

    updateFields.push(`updatedat = NOW()`);

    const updateQuery = `UPDATE messages SET ${updateFields.join(', ')} WHERE id = $${paramIndex++} AND senderid = $${paramIndex++} RETURNING *`;
    queryParams.push(id, user.id);

    // Execute update query
    const updateRes = await query(updateQuery, queryParams);
    const updatedRows = updateRes.rows;

    if (updatedRows.length > 0 && passcode !== undefined) {
      await query('UPDATE message_links SET passcode = $1 WHERE message_id = $2', [passcode === null ? null : passcode, id]);
    }

    if (updatedRows.length === 0) {
      // This could happen if the senderid condition fails despite earlier checks (e.g., race condition or if the message was deleted)
      // Or if the ID itself was not found in this atomic operation.
      res.status(404).json({ error: 'Message not found or update failed due to ownership mismatch.' });
      return;
    }

    const updatedMessage = updatedRows[0];

    res.status(200).json({
      id: updatedMessage.id,
      senderId: updatedMessage.senderid,
      content: updatedMessage.content,
      imageUrl: updatedMessage.imageurl,
      mediaType: updatedMessage.mediatype,
      mediaSize: updatedMessage.media_size,
      shareableLink: visibleShareableLink(updatedMessage.shareablelink),
      passcode: updatedMessage.passcode,
      reactionLength: updatedMessage.reaction_length,
      createdAt: new Date(updatedMessage.createdat).toISOString(),
      updatedAt: new Date(updatedMessage.updatedat).toISOString(),
    });
    return;

  } catch (error) {
    console.error('Error updating message:', error);
    res.status(500).json({ error: 'Failed to update message' });
    return;
  }
};

export const createMessageLink = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const onetime = req.body.onetime === 'true' || req.body.onetime === true;

  if (!req.user) {
    res.status(401).json({ error: 'Authentication required to create links.' });
    return;
  }

  const { idempotencyKey } = req.body;
  if (idempotencyKey !== undefined && (
    typeof idempotencyKey !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)
  )) {
    res.status(400).json({ error: 'Invalid link request ID' });
    return;
  }

  const user = req.user as AppUser;

  const { rows: messageRows } = await query('SELECT * FROM messages WHERE id = $1', [id]);
  if (!messageRows.length) {
    res.status(404).json({ error: 'Message not found' });
    return;
  }
  const message = messageRows[0];
  if (message.senderid !== user.id) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  // Use the row UUID for deduplication. The public token is always server-generated.
  const requestId = idempotencyKey ?? crypto.randomUUID();
  const generated = generateShareableLink();
  const inserted = await query(
    `INSERT INTO message_links (id, message_id, link_id, passcode, onetime)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO NOTHING RETURNING link_id`,
    [requestId, message.id, generated.id, message.passcode, onetime]
  );
  if (inserted.rowCount) {
    res.status(201).json({ ...generated, onetime });
    return;
  }

  // A separate statement sees the winning transaction after a concurrent insert.
  // Never reset viewed or change a passcode when replaying an existing request.
  const existing = await query(
    'SELECT link_id FROM message_links WHERE id = $1 AND message_id = $2 AND onetime = $3',
    [requestId, message.id, onetime]
  );
  if (!existing.rows.length) {
    res.status(409).json({ error: 'Link request conflict' });
    return;
  }
  res.status(200).json({ ...generateShareableLink(existing.rows[0].link_id), onetime });
};

export const getMessageLinks = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const user = req.user as AppUser;
  const { rows: msgRows } = await query('SELECT senderid FROM messages WHERE id = $1', [id]);
  if (!msgRows.length) {
    res.status(404).json({ error: 'Message not found' });
    return;
  }
  if (msgRows[0].senderid !== user.id) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const { rows } = await query(
    'SELECT link_id, onetime, viewed, created_at, updated_at FROM message_links WHERE message_id = $1 ORDER BY created_at ASC',
    [id]
  );
  const liveOneTime = rows.filter(r => r.onetime && !r.viewed).length;
  const expiredOneTime = rows.filter(r => r.onetime && r.viewed).length;
  res.status(200).json({
    links: rows.map(r => ({
      id: r.link_id,
      onetime: r.onetime,
      viewed: r.viewed,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    })),
    stats: { liveOneTime, expiredOneTime }
  });
};

async function revokeMessageLink(linkId: string, senderId: string) {
  return inTransaction(async client => {
    // Lock the parent first, as in initReaction, then recheck the link on delete.
    const { rows } = await client.query(
      `SELECT m.id, m.senderid FROM messages m
       JOIN message_links ml ON ml.message_id = m.id
       WHERE ml.link_id = $1 FOR UPDATE OF m`,
      [linkId]
    );
    if (!rows.length) {
      // Earlier deletions removed only the link row. Allow the owner to revoke
      // the exact URL still accepted by the two legacy read paths.
      const revoked = await client.query(
        `UPDATE messages SET shareablelink = 'revoked:' || id::text, updatedat = NOW()
         WHERE senderid = $1 AND shareablelink = $2`,
        [senderId, legacyShareableUrl(linkId)]
      );
      return revoked.rowCount ? 200 : 404;
    }
    if (rows[0].senderid !== senderId) return 403;

    const removed = await client.query(
      'DELETE FROM message_links WHERE link_id = $1 AND message_id = $2',
      [linkId, rows[0].id]
    );
    if (!removed.rowCount) return 404;

    // Invalidate the original URL even if FRONTEND_URL has since changed.
    // A unique non-URL value also works with legacy NOT NULL/UNIQUE columns.
    await client.query(
      `UPDATE messages SET shareablelink = 'revoked:' || id::text, updatedat = NOW()
       WHERE id = $1 AND right(shareablelink, length($2::text) + 3) = '/m/' || $2`,
      [rows[0].id, linkId]
    );
    return 200;
  });
}

export const deleteMessageLink = async (req: Request, res: Response): Promise<void> => {
  const { linkId } = req.params;
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (typeof linkId !== 'string' || !linkId) {
    res.status(400).json({ error: 'Invalid link ID' });
    return;
  }
  try {
    const result = await revokeMessageLink(linkId, (req.user as AppUser).id);
    if (result !== 200) {
      res.status(result).json({ error: result === 403 ? 'Forbidden' : 'Link not found' });
      return;
    }
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error deleting message link:', error);
    res.status(500).json({ error: 'Failed to delete message link' });
  }
};

export const deleteAllReactionsForMessage = async (req: Request, res: Response): Promise<void> => {
  const { messageId } = req.params;

  // Validate messageId as UUID
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof messageId !== 'string' || !uuidRegex.test(messageId)) {
    res.status(400).json({ error: 'Invalid Message ID format.' });
    return;
  }

  try {
    // Verify Message Exists
    const messageExistsResult = await query('SELECT id FROM messages WHERE id = $1', [messageId]);
    if (messageExistsResult.rows.length === 0) {
      res.status(404).json({ error: 'Message not found.' });
      return;
    }

    // Fetch all reactions for the message to get their IDs and videoUrls
    const reactionsResult = await query('SELECT id, videourl FROM reactions WHERE messageid = $1', [messageId]);
    const reactionsToDelete = reactionsResult.rows; // Array of { id: reactionId, videourl: videoUrl }

    if (reactionsToDelete.length === 0) {
      res.status(200).json({ success: true, message: 'No reactions found for this message. Nothing to delete.' });
      return;
    }

    // Collect all reaction IDs
    const reactionIds = reactionsToDelete.map(r => r.id);

    // Gather media URLs from replies for cleanup before deletion
    let replyMedia: { mediaurl: string }[] = [];
    if (reactionIds.length > 0) {
      const replyResult = await query(
        'SELECT mediaurl FROM replies WHERE reactionid = ANY($1::uuid[]) AND mediaurl IS NOT NULL',
        [reactionIds]
      );
      replyMedia = replyResult.rows;
      // Delete associated replies for all fetched reactions
      await query('DELETE FROM replies WHERE reactionid = ANY($1::uuid[])', [reactionIds]);
    }
    
    // Delete all reactions associated with the messageId
    await query('DELETE FROM reactions WHERE messageid = $1', [messageId]);

    // Attempt to delete associated videos from Cloudinary
    let cloudinaryDeletionsFailed = false;
    for (const reaction of reactionsToDelete) {
      if (reaction.videourl) {
        try {
          console.log(`Attempting to delete reaction video from Cloudinary: ${reaction.videourl}`);
          await deleteFromCloudinary(reaction.videourl);
          console.log(`Successfully deleted reaction video: ${reaction.videourl}`);
        } catch (cloudinaryError) {
          cloudinaryDeletionsFailed = true;
          console.error(`Failed to delete reaction video ${reaction.videourl} from Cloudinary:`, cloudinaryError);
          // Log error, but don't fail the entire operation
        }
      }
    }

    for (const rm of replyMedia) {
      if (rm.mediaurl) {
        try {
          await deleteFromCloudinary(rm.mediaurl);
        } catch (cloudinaryError) {
          cloudinaryDeletionsFailed = true;
          console.error(`Failed to delete reply media ${rm.mediaurl} from Cloudinary:`, cloudinaryError);
        }
      }
    }

    let responseMessage = 'All reactions and their replies for the message have been deleted successfully.';
    if (cloudinaryDeletionsFailed) {
      responseMessage += ' Some Cloudinary deletions may have failed, check logs.';
    }

    res.status(200).json({ success: true, message: responseMessage });
    return;

  } catch (dbError) {
    console.error(`Error during database operation for message ${messageId} while deleting all reactions:`, dbError);
    res.status(500).json({ error: 'Failed to delete all reactions for the message due to a server error.' });
    return;
  }
};

export const deleteReactionById = async (req: Request, res: Response): Promise<void> => {
  const { reactionId } = req.params;

  // Validate reactionId as UUID
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof reactionId !== 'string' || !uuidRegex.test(reactionId)) {
    res.status(400).json({ error: 'Invalid Reaction ID format.' });
    return;
  }

  try {
    // Fetch Reaction to get videoUrl
    const reactionQueryResult = await query('SELECT videourl FROM reactions WHERE id = $1', [reactionId]);

    if (reactionQueryResult.rows.length === 0) {
      res.status(404).json({ error: 'Reaction not found.' });
      return;
    }
    const reactionVideoUrl = reactionQueryResult.rows[0].videourl;

    // Gather reply media URLs before deletion
    const replyMediaRes = await query(
      'SELECT mediaurl FROM replies WHERE reactionid = $1 AND mediaurl IS NOT NULL',
      [reactionId]
    );
    const replyMedia = replyMediaRes.rows as { mediaurl: string }[];

    // Database Deletion (Order is Important)
    // 1. Delete associated replies
    await query('DELETE FROM replies WHERE reactionid = $1', [reactionId]);

    // 2. Delete the reaction itself
    await query('DELETE FROM reactions WHERE id = $1', [reactionId]);

    // Cloudinary Deletion
    let cloudinaryDeletionFailed = false;
    if (reactionVideoUrl) {
      try {
        console.log(`Attempting to delete reaction video from Cloudinary: ${reactionVideoUrl}`);
        await deleteFromCloudinary(reactionVideoUrl);
        console.log(`Successfully deleted reaction video: ${reactionVideoUrl}`);
      } catch (cloudinaryError) {
        cloudinaryDeletionFailed = true;
        console.error(`Failed to delete reaction video ${reactionVideoUrl} from Cloudinary:`, cloudinaryError);
        // Log error, but don't fail the entire operation
      }
    }

    for (const rm of replyMedia) {
      if (rm.mediaurl) {
        try {
          await deleteFromCloudinary(rm.mediaurl);
        } catch (cloudinaryError) {
          cloudinaryDeletionFailed = true;
          console.error(`Failed to delete reply media ${rm.mediaurl} from Cloudinary:`, cloudinaryError);
        }
      }
    }

    let responseMessage = 'Reaction and associated replies deleted successfully.';
    if (cloudinaryDeletionFailed) {
      responseMessage += ' Cloudinary deletion may have failed, check logs.';
    }

    res.status(200).json({ success: true, message: responseMessage });
    return;

  } catch (dbError) {
    console.error(`Error during database operation for reaction ${reactionId}:`, dbError);
    res.status(500).json({ error: 'Failed to delete reaction due to a server error.' });
    return;
  }
};

export const getMessageByShareableLink = async (req: Request, res: Response): Promise<void> => {
  try {
    const { linkId } = req.params;
    if (typeof linkId !== 'string' || !linkId) {
      res.status(400).json({ error: 'Invalid link ID' });
      return;
    }
    const { rows } = await query(
      `SELECT m.*, ml.onetime, ml.viewed, ml.passcode
       FROM message_links ml
       JOIN messages m ON ml.message_id = m.id
       WHERE ml.link_id = $1`,
      [linkId]
    );

    let message = rows[0];
    if (!message) {
      const shareableLink = legacyShareableUrl(linkId);
      const legacy = await query('SELECT * FROM messages WHERE shareablelink = $1', [shareableLink]);
      if (!legacy.rows.length) {
        res.status(404).json({ error: 'Message not found' });
        return;
      }
      message = legacy.rows[0];
    }

    const linkViewed = message.viewed || false;
    const hasPasscode = !!message.passcode;

    if (hasPasscode) {
      res.status(200).json({
        id: message.id,
        hasPasscode: true,
        onetime: message.onetime || false,
        linkViewed,
        reaction_length: message.reaction_length,
        createdAt: new Date(message.createdat).toISOString()
      });
      return;
    }

    const messageFilename = message.imageurl
      ? buildFilename(message.content, null, 'message', message.createdat, message.imageurl)
      : null;

    res.status(200).json({
      id: message.id,
      content: message.content,
      imageUrl: message.imageurl,
      hasPasscode: false,
      onetime: message.onetime || false,
      linkViewed,
      reaction_length: message.reaction_length,
      mediaSize: message.media_size,
      downloadUrl: message.imageurl && messageFilename ? generateDownloadUrl(message.imageurl, messageFilename) : undefined,
      createdAt: new Date(message.createdat).toISOString()
    });
    return;

  } catch (error) {
    console.error('Error getting message by shareable link:', error);
    res.status(500).json({ error: 'Failed to get message' });
    return;
  }
};

export const verifyMessagePasscode = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (typeof id !== 'string' || !id) {
      res.status(400).json({ error: 'Invalid link ID' });
      return;
    }
    const { passcode } = req.body;

    const { rows } = await query(
      `SELECT m.*, ml.id as link_id, ml.onetime, ml.viewed
       FROM message_links ml
       JOIN messages m ON ml.message_id = m.id
       WHERE ml.link_id = $1`,
      [id]
    );

    let message = rows[0];
    if (!message) {
      const shareableLink = legacyShareableUrl(id);
      const legacy = await query('SELECT * FROM messages WHERE shareablelink = $1', [shareableLink]);
      if (!legacy.rows.length) {
        res.status(404).json({ error: 'Message not found' });
        return;
      }
      message = legacy.rows[0];
    }

    const linkViewed = message.viewed || false;

    if (message.passcode !== passcode) {
      res.status(403).json({ error: 'Invalid passcode', verified: false });
      return;
    }

    // Mark message as viewed asynchronously
    query('UPDATE messages SET viewed = true WHERE id = $1', [message.id]).catch(err => {
      console.error('Failed to mark message as viewed after passcode verification:', err);
    });

    const messageFilename = message.imageurl
      ? buildFilename(message.content, null, 'message', message.createdat, message.imageurl)
      : null;

    res.status(200).json({
      verified: true,
      message: {
        id: message.id,
        content: message.content,
        imageUrl: message.imageurl,
        hasPasscode: true,
        onetime: message.onetime || false,
        linkViewed,
        passcodeVerified: true,
        mediaSize: message.media_size,
        downloadUrl: message.imageurl && messageFilename ? generateDownloadUrl(message.imageurl, messageFilename) : undefined,
        createdAt: new Date(message.createdat).toISOString()
      }
    });
    return;

  } catch (error) {
    console.error('Error verifying passcode:', error);
    res.status(500).json({ error: 'Failed to verify passcode' });
    return;
  }
};

export const recordReaction = async (req: Request, res: Response): Promise<void> => {
  if (process.env.NODE_ENV === 'development') {
    console.log("[RecordReactionLog] Entering function. req.params.id:", req.params.id);
  }
  try {

    const { id: messageId_param } = req.params; // Message ID or shareable link part
    const { name } = req.body; // Name for the reaction (optional)

    // 1. Fetch Message Details (primarily to resolve shareable link to actual ID, and get senderid for isreply update)
    // Limits (per-message, sender's monthly) are now assumed to be handled by initReaction.
    const messageQueryText = `
      SELECT
        id AS actual_message_id,
        senderid
        -- max_reactions_allowed is no longer needed here for limit checks
      FROM messages
      WHERE id = $1 OR shareablelink LIKE $2`;
    const messageResult = await query(messageQueryText, [messageId_param, `%${messageId_param}%`]);

    if (messageResult.rows.length === 0) {
      if (process.env.NODE_ENV === 'development') {
        console.log(`[RecordReactionLog] Message not found for param: ${messageId_param}`);
      }
      res.status(404).json({ error: 'Message not found.' });
      return;
    }
    const messageDetails = messageResult.rows[0];
    const actualMessageId = messageDetails.actual_message_id; // This is the true UUID of the message
    // messageSenderId is available from messageDetails.senderid for updating 'isreply' via actualMessageId.
    if (process.env.NODE_ENV === 'development') {
      console.log(`[RecordReactionLog] Resolved message. Actual ID: ${actualMessageId}, Sender ID: ${messageDetails.senderid}`);
    }

    // Limit checks (sender and per-message) are now handled by initReaction.
    // Reactor authentication is handled by middleware.
    // This function now directly proceeds to file upload and reaction recording.

    if (!req.file) {
      if (process.env.NODE_ENV === 'development') {
        console.log("[RecordReactionLog] No reaction video provided.");
      }
      res.status(400).json({ error: 'No reaction video provided' });
      return;
    }

    const senderPrefRes = await query('SELECT moderate_videos FROM users WHERE id = $1', [messageDetails.senderid]);
    const moderateVideos = senderPrefRes.rows.length ? senderPrefRes.rows[0].moderate_videos === true : false;

    if (process.env.NODE_ENV === 'development') {
      console.log('[recordReaction] sender moderate_videos:', moderateVideos);
    }

    const { secure_url: actualVideoUrl, thumbnail_url: actualThumbnailUrl, duration: videoDuration, moderation: vidModeration } = await uploadVideoToCloudinaryWithRetry(
      req.file.buffer,
      req.file.size,
      'reactions',
      moderateVideos ? { moderation: 'aws_rek_video' } : {}
    );
    const durationInSeconds = videoDuration !== null ? Math.round(videoDuration) : 0;
    if (process.env.NODE_ENV === 'development') {
      console.log(`[RecordReactionLog] Video uploaded. URL: ${actualVideoUrl}, Thumbnail: ${actualThumbnailUrl}, Duration: ${durationInSeconds}s`);
    }

    let moderationStatus = 'not_required';
    let moderationDetails: string | null = null;
    let originalVideoUrl = actualVideoUrl;
    if (moderateVideos) {
      if (vidModeration) {
        const mod = Array.isArray(vidModeration) ? vidModeration[0] : vidModeration;
        if (typeof mod === 'object') {
          moderationStatus = mod.status || 'pending';
        } else if (typeof mod === 'string') {
          moderationStatus = mod;
        }
        moderationDetails = JSON.stringify(mod);
        if (process.env.NODE_ENV === 'development') {
          console.log('[Moderation] Reaction video moderation result:', mod);
        }
      } else {
        moderationStatus = 'pending';
        if (process.env.NODE_ENV === 'development') {
          console.log('[Moderation] Reaction video moderation pending');
        }
      }
    }

    const reactionInsertQuery = `
      INSERT INTO reactions (messageid, videourl, thumbnailurl, duration, createdat, updatedat${name ? ', name' : ''}, moderation_status, moderation_details, original_videourl)
      VALUES ($1, $2, $3, $4, NOW(), NOW()${name ? ', $5' : ''}, $${name ? '6' : '5'}, $${name ? '7' : '6'}, $${name ? '8' : '7'}) RETURNING id`;
    const reactionQueryParams = [actualMessageId, actualVideoUrl, actualThumbnailUrl, durationInSeconds];
    if (name) {
      reactionQueryParams.push(name);
    }
    reactionQueryParams.push(moderationStatus, moderationDetails, originalVideoUrl);
    const reactionId = await persistUpload(actualVideoUrl, async client => {
      await markMessageReplied(client, actualMessageId);
      const { rows: [inserted] } = await client.query(reactionInsertQuery, reactionQueryParams);
      if (!inserted?.id) throw new Error('Reaction insert returned no ID');
      return inserted.id;
    }, async id => {
      const saved = await query('SELECT 1 FROM reactions WHERE id = $1 AND original_videourl = $2',
        [id, actualVideoUrl]);
      return saved.rows.length > 0;
    });
    res.status(201).json({
      success: true,
      message: 'Reaction recorded successfully',
      reactionId
    });

  } catch (error) {
    if (error instanceof WriteRejected) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('[RecordReactionLog] Error during reaction recording process:', error);
    res.status(500).json({ error: 'Failed to record reaction due to a server error.' });
    return;
  }
};

export const recordTextReply = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id: reactionId } = req.params;
    const { text } = req.body;

    if (!text?.trim()) {
      res.status(400).json({ error: 'Reply text is required' });
      return;
    }
    if (text.length > 500) {
      res.status(400).json({ error: 'Reply text too long' });
      return;
    }

    await inTransaction(async client => {
      const { rows: [reaction] } = await client.query(
        'SELECT messageid FROM reactions WHERE id = $1', [reactionId]
      );
      if (!reaction) throw new WriteRejected(404, 'Reaction not found');
      await markMessageReplied(client, reaction.messageid);
      const saved = await client.query(
        'INSERT INTO replies (reactionid, text, createdat, updatedat) VALUES ($1, $2, NOW(), NOW())',
        [reactionId, text.trim()]
      );
      if (saved.rowCount !== 1) throw new Error('Reply insert failed');
    });

    res.status(200).json({ success: true, message: 'Reply saved to reaction' });
    return;

  } catch (error) {
    if (error instanceof WriteRejected) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Error recording reply:', error);
    res.status(500).json({ error: 'Failed to record reply' });
    return;
  }
};

export const recordMediaReply = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id: reactionId } = req.params;
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : null;
    if (!req.file) {
      res.status(400).json({ error: 'No media file provided' });
      return;
    }

    if (text && text.length > 500) {
      res.status(400).json({ error: 'Reply text too long' });
      return;
    }

    const reactionRes = await query('SELECT messageid FROM reactions WHERE id = $1', [reactionId]);
    if (!reactionRes.rows.length) {
      res.status(404).json({ error: 'Reaction not found' });
      return;
    }
    const messageId = reactionRes.rows[0].messageid;

    const mediatype = 'video';

    const senderPrefRes = await query('SELECT moderate_videos FROM messages m JOIN users u ON m.senderid = u.id WHERE m.id = $1', [messageId]);
    const moderateVideos = senderPrefRes.rows.length ? senderPrefRes.rows[0].moderate_videos === true : false;

    const uploadResult = await uploadVideoToCloudinaryWithRetry(
      req.file.buffer,
      req.file.size,
      'reply_media',
      moderateVideos ? { moderation: 'aws_rek_video' } : {}
    );

    const mediaUrl = uploadResult.secure_url;
    const thumbnailUrl = uploadResult.thumbnail_url;
    const duration = uploadResult.duration !== null && uploadResult.duration !== undefined
      ? Math.round(uploadResult.duration)
      : 0;

    await persistUpload(mediaUrl, async client => {
      await markMessageReplied(client, messageId);
      const reply = await client.query(
        `INSERT INTO replies (reactionid, text, mediaurl, mediatype, thumbnailurl, duration, createdat, updatedat)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())`,
        [reactionId, text, mediaUrl, mediatype, thumbnailUrl, duration]
      );
      if (reply.rowCount !== 1) throw new Error('Reply insert failed');
    }, async () => {
      const saved = await query(
        'SELECT 1 FROM replies WHERE reactionid = $1 AND mediaurl = $2 LIMIT 1',
        [reactionId, mediaUrl]
      );
      return saved.rows.length > 0;
    });

    res.status(200).json({ success: true });
    return;
  } catch (error) {
    if (error instanceof WriteRejected) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Error recording media reply:', error);
    res.status(500).json({ error: 'Failed to record media reply' });
    return;
  }
};

export const getReactionById = async (req: Request, res: Response): Promise<void> => {
    try {
      const { id } = req.params;

      const { rows } = await query(
        `SELECT id, messageid, videourl, thumbnailurl, duration, name, createdat
         FROM reactions
         WHERE id = $1`,
        [id]
      );

      if (!rows.length) {
        res.status(404).json({ error: 'Reaction not found' });
        return;
      }

      const reaction = rows[0];
      const msgRes = await query('SELECT content FROM messages WHERE id = $1', [reaction.messageid]);
      const messageTitle = msgRes.rows.length ? msgRes.rows[0].content : '';

      const replyRes = await query('SELECT id, text, mediaurl, mediatype, thumbnailurl, duration, createdat FROM replies WHERE reactionid = $1', [id]);

      const reactionFilename = buildFilename(messageTitle, reaction.name || null, 'reaction', reaction.createdat, reaction.videourl);

      res.status(200).json({
        ...reaction,
        createdAt: new Date(reaction.createdat).toISOString(),
        downloadUrl: generateDownloadUrl(reaction.videourl, reactionFilename),
        replies: replyRes.rows.map(r => {
          const replyFilename = buildFilename(messageTitle, reaction.name || null, 'reply', r.createdat, r.mediaurl);
          return {
            id: r.id,
            text: r.text,
            mediaUrl: r.mediaurl,
            mediaType: r.mediatype,
            thumbnailUrl: r.thumbnailurl,
            duration: r.duration,
            downloadUrl: generateDownloadUrl(r.mediaurl, replyFilename),
            createdAt: new Date(r.createdat).toISOString()
          };
        })
      });
      return;
    } catch (error) {
      console.error('Error fetching reaction by ID:', error);
      res.status(500).json({ error: 'Failed to get reaction' });
      return;
    }
  };

export const deleteMessageAndReaction = async (req: Request, res: Response): Promise<void> => {
  const { id: paramId } = req.params; // paramId can be message UUID or shareableLink part

  try {
    // 1. Fetch Message and its imageUrl
    // Try finding by direct ID first, then by shareable link part.
    let messageQueryResult = await query('SELECT id, imageurl FROM messages WHERE id = $1', [paramId]);
    if (messageQueryResult.rows.length === 0) {
      // Try finding by shareable link if not a direct UUID match (or if paramId wasn't a UUID)
      // Constructing the like pattern for shareableLink
      const shareableLinkPattern = `%/${paramId}`;
      messageQueryResult = await query('SELECT id, imageurl FROM messages WHERE shareablelink LIKE $1', [shareableLinkPattern]);
    }

    if (messageQueryResult.rows.length === 0) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    const message = messageQueryResult.rows[0];
    const messageId = message.id; // Actual UUID of the message
    const messageImageUrl = message.imageurl;

    // 2. Fetch Reactions and their videoUrls
    const reactionsQueryResult = await query('SELECT id, videourl FROM reactions WHERE messageid = $1', [messageId]);
    const reactions = reactionsQueryResult.rows; // Array of { id: reactionId, videourl: videoUrl }

    const reactionIds = reactions.map(r => r.id);
    let replyMedia: { mediaurl: string }[] = [];
    if (reactionIds.length) {
      const replyRes = await query(
        'SELECT mediaurl FROM replies WHERE reactionid = ANY($1::uuid[]) AND mediaurl IS NOT NULL',
        [reactionIds]
      );
      replyMedia = replyRes.rows;
    }

    // 3. Database Deletion (Order is Important)
    // For each reaction found, delete its associated replies
    for (const reaction of reactions) {
      if (reaction.id) {
        await query('DELETE FROM replies WHERE reactionid = $1', [reaction.id]);
      }
    }

    // Delete all reactions associated with the messageId
    await query('DELETE FROM reactions WHERE messageid = $1', [messageId]);

    // Delete the message itself
    await query('DELETE FROM messages WHERE id = $1', [messageId]);

    // 4. Cloudinary Deletion (after successful DB deletions)
    let cloudinaryDeletionsFailed = false;
    if (messageImageUrl) {
      try {
        console.log(`Attempting to delete message image from Cloudinary: ${messageImageUrl}`);
        await deleteFromCloudinary(messageImageUrl);
        console.log(`Successfully deleted message image: ${messageImageUrl}`);
      } catch (cloudinaryError) {
        cloudinaryDeletionsFailed = true;
        console.error(`Failed to delete message image ${messageImageUrl} from Cloudinary:`, cloudinaryError);
        // Log error, but don't fail the entire operation
      }
    }

    for (const reaction of reactions) {
      if (reaction.videourl) {
        try {
          console.log(`Attempting to delete reaction video from Cloudinary: ${reaction.videourl}`);
          await deleteFromCloudinary(reaction.videourl);
          console.log(`Successfully deleted reaction video: ${reaction.videourl}`);
        } catch (cloudinaryError) {
          cloudinaryDeletionsFailed = true;
          console.error(`Failed to delete reaction video ${reaction.videourl} from Cloudinary:`, cloudinaryError);
          // Log error, but don't fail the entire operation
        }
      }
    }

    for (const rm of replyMedia) {
      if (rm.mediaurl) {
        try {
          await deleteFromCloudinary(rm.mediaurl);
        } catch (cloudinaryError) {
          cloudinaryDeletionsFailed = true;
          console.error(`Failed to delete reply media ${rm.mediaurl} from Cloudinary:`, cloudinaryError);
        }
      }
    }
    
    let responseMessage = 'Message and associated data deleted successfully.';
    if (cloudinaryDeletionsFailed) {
        responseMessage += ' Some Cloudinary deletions may have failed, check logs.';
    }

    res.status(200).json({ success: true, message: responseMessage });
    return;

  } catch (dbError) {
    console.error('Error during database operation in deleteMessageAndReaction:', dbError);
    res.status(500).json({ error: 'Failed to delete message and associated data due to a server error.' });
    return;
  }
};

export const initReaction = async (req: Request, res: Response): Promise<void> => {
  const { messageId } = req.params;
  const { sessionid, name, linkId } = req.body;
  if (typeof sessionid !== 'string' || !sessionid.trim()) {
    res.status(400).json({ error: 'Missing session ID' });
    return;
  }
  if (linkId != null && typeof linkId !== 'string') {
    res.status(400).json({ error: 'Invalid link ID' });
    return;
  }

  try {
    const result = await inTransaction(async client => {
      // Serialize initializations for this message, including retries without a link.
      const { rows: [message] } = await client.query(
        'SELECT senderid, max_reactions_allowed FROM messages WHERE id = $1 FOR UPDATE',
        [messageId]
      );
      if (!message) return { status: 404, body: { error: 'Message not found.' } };

      let link;
      if (linkId) {
        const linkResult = await client.query(
          `SELECT onetime, viewed, redeemed_reaction_id FROM message_links
           WHERE link_id = $1 AND message_id = $2 FOR UPDATE`,
          [linkId, messageId]
        );
        link = linkResult.rows[0];
        if (!link) return { status: 404, body: { error: 'Link not found' } };
      }

      // A lost acknowledgement must not cost another use or another quota slot.
      const { rows: [existing] } = await client.query(
        'SELECT id FROM reactions WHERE messageid = $1 AND sessionid = $2',
        [messageId, sessionid]
      );
      // A session may already have reacted through another link to this message.
      if (link?.onetime && link.viewed && (!existing || link.redeemed_reaction_id !== existing.id)) {
        return { status: 403, body: { error: 'Link expired' } };
      }
      if (existing) return { status: 200, body: { reactionId: existing.id } };

      // Lock the shared monthly quota across all of this sender's messages.
      const { rows: [sender] } = await client.query(
        `SELECT id, max_reactions_per_month, reactions_received_this_month, last_usage_reset_date
         FROM users WHERE id = $1 FOR UPDATE`,
        [message.senderid]
      );
      if (!sender) throw new Error('Message sender not found');

      const checkedAt = new Date();
      const reset = needsUsageReset(sender.last_usage_reset_date, checkedAt);
      const received = reset ? 0 : Number(sender.reactions_received_this_month ?? 0);
      const limitReached = {
        status: 403,
        body: { error: 'This user can no longer receive reaction at this time (limit reached).' }
      };
      const monthlyLimit = sender.max_reactions_per_month;
      if (monthlyLimit != null && monthlyLimit >= 0 && received >= monthlyLimit) {
        return limitReached;
      }
      const messageLimit = message.max_reactions_allowed;
      if (messageLimit != null && messageLimit >= 0) {
        const { rows: [total] } = await client.query(
          'SELECT COUNT(*) FROM reactions WHERE messageid = $1', [messageId]
        );
        if (Number(total.count) >= messageLimit) return limitReached;
      }

      const { rows: [reaction] } = await client.query(
        `INSERT INTO reactions (messageid, sessionid, createdat, updatedat${name ? ', name' : ''})
         VALUES ($1, $2, NOW(), NOW()${name ? ', $3' : ''}) RETURNING id`,
        name ? [messageId, sessionid, name] : [messageId, sessionid]
      );
      if (!reaction?.id) throw new Error('Reaction insert returned no ID');

      const usage = await client.query(
        `UPDATE users SET
           reactions_received_this_month = CASE WHEN $2 THEN 1 ELSE COALESCE(reactions_received_this_month, 0) + 1 END,
           current_messages_this_month = CASE WHEN $2 THEN 0 ELSE current_messages_this_month END,
           last_usage_reset_date = CASE WHEN $2 THEN $3 ELSE last_usage_reset_date END
         WHERE id = $1`,
        [sender.id, reset, checkedAt]
      );
      if (usage.rowCount !== 1) throw new Error('Sender quota update failed');

      if (link?.onetime) {
        const used = await client.query(
          `UPDATE message_links SET viewed = true, redeemed_reaction_id = $3, updated_at = NOW()
           WHERE link_id = $1 AND message_id = $2 AND viewed IS NOT TRUE`,
          [linkId, messageId, reaction.id]
        );
        if (used.rowCount !== 1) throw new Error('One-time link update failed');
      }
      return { status: 201, body: { reactionId: reaction.id } };
    });

    res.status(result.status).json(result.body);
  } catch (error) {
    console.error('Error initializing reaction:', error);
    res.status(500).json({ error: 'Failed to initialize reaction' });
  }
};

export const uploadReactionVideo = async (req: Request, res: Response): Promise<void> => {
  const { reactionId } = req.params;
  if (!req.file) {
    res.status(400).json({ error: 'No video file provided' });
    return;
  }

  try {
    // Determine moderation preference based on the owner of the parent message
    const reactionRes = await query('SELECT messageid FROM reactions WHERE id = $1', [reactionId]);
    if (!reactionRes.rows.length) {
      res.status(404).json({ error: 'Reaction not found' });
      return;
    }
    const messageId = reactionRes.rows[0].messageid;
    const senderPrefRes = await query('SELECT senderid, moderate_videos FROM messages m JOIN users u ON m.senderid = u.id WHERE m.id = $1', [messageId]);
    const moderateVideos = senderPrefRes.rows.length ? senderPrefRes.rows[0].moderate_videos === true : false;

    if (process.env.NODE_ENV === 'development') {
      console.log('[uploadReactionVideo] message owner moderate_videos:', moderateVideos);
    }

    const { secure_url: actualVideoUrl, thumbnail_url: actualThumbnailUrl, duration: videoDuration, moderation: vidModeration } = await uploadVideoToCloudinaryWithRetry(
      req.file.buffer,
      req.file.size,
      'reactions',
      moderateVideos ? { moderation: 'aws_rek_video' } : {}
    );
    const duration = videoDuration !== null ? Math.round(videoDuration) : 0; // Use dynamic duration, default to 0 if null

    let moderationStatus = 'not_required';
    let moderationDetails: string | null = null;
    let originalVideoUrl = actualVideoUrl;

    if (moderateVideos) {
      if (vidModeration) {
        const mod = Array.isArray(vidModeration) ? vidModeration[0] : vidModeration;
        if (typeof mod === 'object') {
          moderationStatus = mod.status || 'pending';
        } else if (typeof mod === 'string') {
          moderationStatus = mod;
        }
        moderationDetails = JSON.stringify(mod);
        if (process.env.NODE_ENV === 'development') {
          console.log('[Moderation] Reaction video moderation result:', mod);
        }
      } else {
        moderationStatus = 'pending';
        if (process.env.NODE_ENV === 'development') {
          console.log('[Moderation] Reaction video moderation pending');
        }
      }
    }

    const updateQuery = `UPDATE reactions
       SET videourl = $1, thumbnailurl = $2, duration = $3, updatedat = NOW(),
           moderation_status = $4, moderation_details = $5, original_videourl = $6
       WHERE id = $7`;
    const updateParams = [actualVideoUrl, actualThumbnailUrl, duration, moderationStatus, moderationDetails, originalVideoUrl, reactionId];

    if (process.env.NODE_ENV === 'development') {
      console.log('[uploadReactionVideo] query:', updateQuery, 'params:', updateParams);
    }

    await persistUpload(actualVideoUrl, async client => {
      await markMessageReplied(client, messageId);
      const { rows: [previous] } = await client.query(
        'SELECT videourl, original_videourl FROM reactions WHERE id = $1 AND messageid = $2 FOR UPDATE',
        [reactionId, messageId]
      );
      if (!previous) throw new WriteRejected(404, 'Reaction not found');

      const result = await client.query(updateQuery, updateParams);
      if (result.rowCount !== 1) throw new WriteRejected(404, 'Reaction not found');

      // A replacement should retire only the old asset, and only on commit.
      await queueMediaDeletion(client,
        [previous.videourl, previous.original_videourl].filter(url => url !== actualVideoUrl)
      );
    }, async () => {
      const saved = await query('SELECT 1 FROM reactions WHERE id = $1 AND original_videourl = $2',
        [reactionId, actualVideoUrl]);
      return saved.rows.length > 0;
    });

    res.status(200).json({
      success: true,
      message: 'Video uploaded successfully',
      videoUrl: actualVideoUrl, // ensure actualVideoUrl is passed in response
    });
    return;
  } catch (error) {
    if (error instanceof WriteRejected) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Error uploading reaction video:', error);
    res.status(500).json({ error: 'Failed to upload reaction video' });
    return;
  }
};

export const getReactionsByMessageId = async (req: Request, res: Response): Promise<void> => { // Ensure this function is not duplicated or malformed
  const { messageId } = req.params;

  try {
    const { rows } = await query(
      `SELECT id, videourl, thumbnailurl, duration, createdat, updatedat 
       FROM reactions 
       WHERE messageid = $1 
       ORDER BY createdat ASC`,
      [messageId]
    );

    const formattedReactions = rows.map(reaction => ({
      id: reaction.id,
      videoUrl: reaction.videourl,
      thumbnailUrl: reaction.thumbnailurl,
      duration: reaction.duration,
      createdAt: new Date(reaction.createdat).toISOString(),
      updatedAt: new Date(reaction.updatedat).toISOString()
    }));

    res.status(200).json(formattedReactions);
    return;
  } catch (error) {
    console.error('Error fetching reactions by message ID:', error);
    res.status(500).json({ error: 'Failed to fetch reactions' });
    return;
  }
};

export const submitMessageForManualReview = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  try {
    const { rows } = await query('SELECT imageurl FROM messages WHERE id = $1', [id]);
    if (!rows.length) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    if (process.env.NODE_ENV === 'development') {
      console.log('[ManualReview] Message manual review request:', { id, imageUrl: rows[0].imageurl });
    }

    await query('UPDATE messages SET moderation_status = $1 WHERE id = $2', ['manual_review', id]);
    res.status(200).json({ success: true });
    return;
  } catch (err) {
    console.error('Manual review submission failed:', err);
    res.status(500).json({ error: 'Failed to submit for manual review' });
    return;
  }
};

export const submitReactionForManualReview = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  try {
    const { rows } = await query('SELECT videourl FROM reactions WHERE id = $1', [id]);
    if (!rows.length) {
      res.status(404).json({ error: 'Reaction not found' });
      return;
    }

    if (process.env.NODE_ENV === 'development') {
      console.log('[ManualReview] Reaction manual review request:', { id, videoUrl: rows[0].videourl });
    }

    await query('UPDATE reactions SET moderation_status = $1 WHERE id = $2', ['manual_review', id]);
    res.status(200).json({ success: true });
    return;
  } catch (err) {
    console.error('Manual review submission failed:', err);
    res.status(500).json({ error: 'Failed to submit for manual review' });
    return;
  }
};
