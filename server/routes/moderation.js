'use strict';

const express = require('express');
const { getDb } = require('../db');
const { requireSession, requireRoomParticipant, requireRoomOwner } = require('../middleware/auth');
const { apiLimiter } = require('../middleware/rateLimit');
const { isValidUuid, sanitizeText } = require('../middleware/sanitize');

function createModerationRouter(io) {
  const router = express.Router();

  /**
   * POST /api/rooms/:roomId/participants/:participantId/remove
   * Owner removes or blocks a participant.
   */
  router.post(
    '/:roomId/participants/:participantId/remove',
    apiLimiter,
    requireSession,
    requireRoomParticipant,
    requireRoomOwner,
    async (req, res, next) => {
      try {
        const { participantId } = req.params;
        const { block = false } = req.body || {};
        if (!isValidUuid(participantId)) {
          return res.status(400).json({ error: 'Invalid participant ID.' });
        }
        if (participantId === req.participant.id) {
          return res.status(400).json({ error: 'Room owner cannot remove themselves.' });
        }

        const db = getDb();
        const target = await db.getParticipantById(participantId);
        if (!target || target.room_id !== req.room.id) {
          return res.status(404).json({ error: 'Participant not found in this room.' });
        }

        const newStatus = block ? 'blocked' : 'removed';
        const updated = await db.updateParticipant(participantId, {
          status: newStatus,
          is_online: false,
        });

        if (io) {
          io.to(req.room.id).emit('participant:removed', {
            roomId: req.room.id,
            participantId,
            status: newStatus,
          });
        }

        return res.json({ participant: updated });
      } catch (err) {
        next(err);
      }
    }
  );

  /**
   * POST /api/rooms/:roomId/reports
   * Any active participant can report abuse or safety concerns.
   */
  router.post('/:roomId/reports', apiLimiter, requireSession, requireRoomParticipant, async (req, res, next) => {
    try {
      const { reportedParticipantId, reason, details = '' } = req.body || {};
      const cleanReason = sanitizeText(reason, 64);
      const cleanDetails = sanitizeText(details, 500);
      if (!cleanReason) {
        return res.status(400).json({ error: 'Report reason is required.' });
      }
      if (reportedParticipantId && !isValidUuid(reportedParticipantId)) {
        return res.status(400).json({ error: 'Invalid reported participant ID.' });
      }

      const db = getDb();
      const report = await db.createReport({
        room_id: req.room.id,
        reporter_participant_id: req.participant.id,
        reported_participant_id: reportedParticipantId || null,
        reason: cleanReason,
        details: cleanDetails || null,
      });

      return res.status(201).json({ reportId: report.id, status: report.status });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createModerationRouter;
