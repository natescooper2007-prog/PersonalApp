const crypto = require("node:crypto");
const express = require("express");
const { localDate } = require("../../core/time");
const { extractEmailDeadlines, EMAIL_MAX_TEXT_LENGTH } = require("../../core/email-deadlines");
const { createConnections } = require("../../core/connections");
const { useClaude } = require("../../core/claude-usage");
const { hasAnyFeature } = require("../../core/feature-access");

const PROCESSING_TIMEOUT_MINUTES = 15;

function invalidRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function validMessage(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalidRequest("Email payload must be an object.");
  }
  const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
  const sender = typeof body.sender === "string" ? body.sender.trim() : "";
  const subject = typeof body.subject === "string" ? body.subject.trim() : "";
  const text = typeof body.text === "string" ? body.text : "";
  const receivedAt = typeof body.receivedAt === "string" ? new Date(body.receivedAt) : null;
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(messageId)) {
    throw invalidRequest("A valid Gmail message ID is required.");
  }
  if (sender.length > 320 || subject.length > 500) {
    throw invalidRequest("Email sender or subject is too long.");
  }
  if (!Number.isFinite(receivedAt?.getTime())) {
    throw invalidRequest("A valid email received date is required.");
  }
  if (!text.trim() || text.length > EMAIL_MAX_TEXT_LENGTH) {
    throw invalidRequest(`Email text must be between 1 and ${EMAIL_MAX_TEXT_LENGTH} characters.`);
  }
  if (body.threadId != null &&
    (typeof body.threadId !== "string" || body.threadId.length > 200)) {
    throw invalidRequest("Email thread ID is invalid.");
  }
  if (body.textTruncated != null && typeof body.textTruncated !== "boolean") {
    throw invalidRequest("Email truncation flag is invalid.");
  }
  return {
    messageId,
    threadId: body.threadId || null,
    sender,
    subject,
    text,
    receivedAt,
    textTruncated: body.textTruncated === true
  };
}

function hasSecret(req, expectedSecret) {
  if (typeof expectedSecret !== "string" || !expectedSecret) return false;
  const authorization = req.get("authorization") || "";
  const match = /^Bearer ([^\s]+)$/.exec(authorization);
  if (!match) return false;
  const supplied = crypto.createHash("sha256").update(match[1]).digest();
  const expected = crypto.createHash("sha256").update(expectedSecret).digest();
  return crypto.timingSafeEqual(supplied, expected);
}

async function claimMessage(database, userId, message) {
  const { rows: inserted } = await database.query(
    `INSERT INTO email_messages
       (user_id, gmail_message_id, thread_id, sender, subject, received_at,
        text_truncated, status, candidates)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing', '[]'::jsonb)
     ON CONFLICT (user_id, gmail_message_id) DO NOTHING
     RETURNING id`,
    [
      userId, message.messageId, message.threadId, message.sender, message.subject,
      message.receivedAt, message.textTruncated
    ]
  );
  if (inserted[0]) return { id: inserted[0].id, claimed: true };

  const { rows: reclaimed } = await database.query(
    `UPDATE email_messages SET
       thread_id = $3, sender = $4, subject = $5, received_at = $6,
       text_truncated = $7, status = 'processing', updated_at = NOW()
     WHERE user_id = $1 AND gmail_message_id = $2
       AND (status = 'failed' OR
         (status = 'processing' AND updated_at < NOW() - ($8 * INTERVAL '1 minute')))
     RETURNING id`,
    [
      userId, message.messageId, message.threadId, message.sender, message.subject,
      message.receivedAt, message.textTruncated, PROCESSING_TIMEOUT_MINUTES
    ]
  );
  if (reclaimed[0]) return { id: reclaimed[0].id, claimed: true };

  const { rows } = await database.query(
    `SELECT id, status FROM email_messages
     WHERE user_id = $1 AND gmail_message_id = $2`,
    [userId, message.messageId]
  );
  return { id: rows[0]?.id, status: rows[0]?.status, claimed: false };
}

// Each person's Gmail script sends their own intake token (Settings → Connections →
// Gmail deadlines); only its SHA-256 is stored, and it decides whose email this is.
function bearerToken(req) {
  const match = /^Bearer ([^\s]+)$/.exec(req.get("authorization") || "");
  return match ? match[1] : null;
}

function createEmailWebhookRouter({
  database,
  connections = database ? createConnections({ database }) : null,
  emailExtractor = extractEmailDeadlines,
  logger = console,
  now = Date.now
} = {}) {
  const router = express.Router();

  router.post("/webhook", async (req, res) => {
    if (!database || !connections) return res.status(503).json({ error: "Database is unavailable." });
    let owner;
    try {
      owner = await connections.intakeUser(bearerToken(req));
    } catch (error) {
      logger.error("Email webhook lookup failed.", error.code || "unknown");
      return res.status(500).json({ error: "Email could not be processed. The script can retry it." });
    }
    if (!owner) return res.status(401).json({ error: "Email webhook authorization failed." });
    // Email intake turned off for this person (Admin or Settings → Sections).
    let intakeOn;
    try {
      intakeOn = await hasAnyFeature(database, owner, ["school.email"]);
    } catch (error) {
      logger.error("Email webhook lookup failed.", error.code || "unknown");
      return res.status(500).json({ error: "Email could not be processed. The script can retry it." });
    }
    if (!intakeOn) return res.status(404).json({ error: "Email intake is off for this account." });

    let message;
    try {
      message = validMessage(req.body);
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }

    try {
      const claim = await claimMessage(database, owner.id, message);
      if (!claim.claimed) {
        if (!claim.id || !claim.status) {
          return res.status(503).json({ error: "Email intake could not claim this message. The script can retry it." });
        }
        if (claim.status === "processing") {
          return res.status(503).json({
            error: "This email is still being processed. The script can retry it."
          });
        }
        return res.status(200).json({
          accepted: true,
          status: claim.status,
          duplicate: true
        });
      }

      try {
        await useClaude(database, owner.id, "email");
        const candidates = await emailExtractor({
          text: message.text,
          sender: message.sender,
          subject: message.subject,
          receivedAt: message.receivedAt.toISOString(),
          textTruncated: message.textTruncated,
          currentDate: localDate(owner.time_zone, new Date(now())),
          timeZone: owner.time_zone
        });
        const storedCandidates = candidates.map((candidate, index) => ({
          id: `c${index}`,
          ...candidate
        }));
        const status = storedCandidates.length ? "review" : "ignored";
        await database.query(
          `UPDATE email_messages SET status = $3, candidates = $4::jsonb, updated_at = NOW()
           WHERE id = $1 AND user_id = $2`,
          [claim.id, owner.id, status, JSON.stringify(storedCandidates)]
        );
        await connections.record(owner.id, "email_intake", null).catch(() => {});
        return res.status(200).json({ accepted: true, status, duplicate: false });
      } catch (error) {
        await database.query(
          `UPDATE email_messages SET status = 'failed', updated_at = NOW()
           WHERE id = $1 AND user_id = $2`,
          [claim.id, owner.id]
        );
        if (error.anthropicError) {
          logger.error("Email Claude extraction failed.", {
            status: error.anthropicError.status,
            type: error.anthropicError.type,
            message: error.anthropicError.message
          });
        } else {
          logger.error("Email deadline extraction failed.", error.status || error.code || "unknown");
        }
        return res.status(error.status || 502).json({ error: error.message });
      }
    } catch (error) {
      logger.error("Email webhook request failed.", error.code || "unknown");
      return res.status(500).json({ error: "Email could not be processed. The script can retry it." });
    }
  });

  return router;
}

module.exports = { createEmailWebhookRouter, hasSecret, validMessage };
