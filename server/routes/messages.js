'use strict';

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const config = require('../config');
const { getDb } = require('../db');
const { requireSession, requireRoomParticipant } = require('../middleware/auth');
const { apiLimiter, uploadLimiter } = require('../middleware/rateLimit');
const { isValidBase64, isValidUuid } = require('../middleware/sanitize');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxFileSizeBytes,
    files: 1,
  },
});

const ALLOWED_MIME_CATEGORIES = new Set(['image', 'video', 'audio', 'document']);

function createMessagesRouter(io) {
  const router = express.Router();

  /**
   * GET /api/rooms/:roomId/messages?limit=50&before=<iso>
   * Returns encrypted messages, reactions, and attachment metadata for the room.
   */
  router.get('/:roomId/messages', apiLimiter, requireSession, requireRoomParticipant, async (req, res, next) => {
    try {
      const db = getDb();
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
      const before = req.query.before ? String(req.query.before) : null;

      const messages = await db.listMessages(req.room.id, { limit, before });
      const messageIds = messages.map((m) => m.id);

      const [reactions, attachments] = await Promise.all([
        db.listReactionsByMessageIds(messageIds),
        db.listAttachmentsByMessageIds(messageIds),
      ]);

      const reactionsByMsg = {};
      for (const r of reactions) {
        if (!reactionsByMsg[r.message_id]) reactionsByMsg[r.message_id] = [];
        reactionsByMsg[r.message_id].push(r);
      }

      const attachmentsByMsg = {};
      for (const a of attachments) {
        if (!attachmentsByMsg[a.message_id]) attachmentsByMsg[a.message_id] = [];
        attachmentsByMsg[a.message_id].push(a);
      }

      const enriched = messages.map((m) => ({
        ...m,
        reactions: reactionsByMsg[m.id] || [],
        attachments: attachmentsByMsg[m.id] || [],
      }));

      return res.json({ messages: enriched });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/rooms/:roomId/attachments
   * Uploads an already client-side-encrypted file blob and encrypted metadata.
   */
  router.post(
    '/:roomId/attachments',
    uploadLimiter,
    requireSession,
    requireRoomParticipant,
    (req, res, next) => {
      upload.single('file')(req, res, (err) => {
        if (err) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({
              error: `File exceeds maximum allowed size of ${Math.round(config.maxFileSizeBytes / (1024 * 1024))} MB.`,
            });
          }
          return res.status(400).json({ error: err.message || 'File upload failed.' });
        }
        next();
      });
    },
    async (req, res, next) => {
      try {
        if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
          return res.status(400).json({ error: 'Encrypted file payload is required.' });
        }

        const { encryptedMetadata, metadataIv, fileIv, mimeCategory, isViewOnce } = req.body || {};
        if (!isValidBase64(encryptedMetadata, 8192) || !isValidBase64(metadataIv, 128) || !isValidBase64(fileIv, 128)) {
          return res.status(400).json({ error: 'Invalid encrypted attachment metadata or IV.' });
        }
        if (!ALLOWED_MIME_CATEGORIES.has(mimeCategory)) {
          return res.status(400).json({ error: 'Unsupported attachment category.' });
        }

        const viewOnceFlag = (isViewOnce === 'true' || isViewOnce === true) && mimeCategory !== 'document';
        const db = getDb();
        const storagePath = `${req.room.id}/${crypto.randomUUID()}.enc`;
        await db.uploadBlob(storagePath, req.file.buffer);

        const attachment = await db.createAttachment({
          room_id: req.room.id,
          uploader_participant_id: req.participant.id,
          storage_path: storagePath,
          encrypted_metadata: encryptedMetadata,
          metadata_iv: metadataIv,
          file_iv: fileIv,
          mime_category: mimeCategory,
          size_bytes: req.file.buffer.length,
          is_view_once: viewOnceFlag,
          viewed_by: [],
        });

        return res.status(201).json({ attachment });
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * GET /api/rooms/:roomId/attachments/:attachmentId
   * Downloads the encrypted blob for authorized room participants.
   */
  router.get('/:roomId/attachments/:attachmentId', apiLimiter, requireSession, requireRoomParticipant, async (req, res, next) => {
    try {
      const { attachmentId } = req.params;
      if (!isValidUuid(attachmentId)) {
        return res.status(400).json({ error: 'Invalid attachment ID.' });
      }
      const db = getDb();
      const attachment = await db.getAttachmentById(attachmentId);
      if (!attachment || attachment.room_id !== req.room.id) {
        return res.status(404).json({ error: 'Attachment not found.' });
      }
      if (
        attachment.is_view_once &&
        attachment.uploader_participant_id !== req.participant.id &&
        Array.isArray(attachment.viewed_by) &&
        attachment.viewed_by.includes(req.participant.id)
      ) {
        return res.status(410).json({ error: 'This view-once media has already been opened.' });
      }

      const buffer = await db.downloadBlob(attachment.storage_path);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader(
        'Cache-Control',
        attachment.is_view_once ? 'private, no-store' : 'private, max-age=86400, immutable'
      );
      return res.send(buffer);
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/rooms/:roomId/attachments/:attachmentId/viewed
   * Marks a view-once attachment as opened/played by the current participant.
   */
  router.post('/:roomId/attachments/:attachmentId/viewed', apiLimiter, requireSession, requireRoomParticipant, async (req, res, next) => {
    try {
      const { attachmentId } = req.params;
      if (!isValidUuid(attachmentId)) {
        return res.status(400).json({ error: 'Invalid attachment ID.' });
      }
      const db = getDb();
      const attachment = await db.getAttachmentById(attachmentId);
      if (!attachment || attachment.room_id !== req.room.id) {
        return res.status(404).json({ error: 'Attachment not found.' });
      }
      const viewedBy = Array.isArray(attachment.viewed_by) ? [...attachment.viewed_by] : [];
      if (!viewedBy.includes(req.participant.id)) {
        viewedBy.push(req.participant.id);
        await db.updateAttachment(attachment.id, { viewed_by: viewedBy });
      }
      if (io) {
        io.to(req.room.id).emit('attachment:viewed', {
          roomId: req.room.id,
          attachmentId: attachment.id,
          messageId: attachment.message_id,
          viewedBy,
        });
      }
      return res.json({ viewed: true, viewedBy });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createMessagesRouter;
