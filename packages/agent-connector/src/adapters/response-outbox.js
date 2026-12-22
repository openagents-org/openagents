'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash, randomUUID } = require('crypto');
const { replaceFile } = require('../replace-file');
const { isTransientNetworkError, isLogPoint } = require('./failure-streak');

const CORRUPT_REPLY_NOTICE =
  'A saved reply could not be delivered because the local response outbox entry was corrupted. Please resend your request.';

const JSON_STRING_FIELD = (key) =>
  new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\["\\\\/bfnrt]|\\\\u[\\da-fA-F]{4}){1,256})"`);

function decodeJsonStringMatch(text, key) {
  const match = JSON_STRING_FIELD(key).exec(text);
  if (!match) return null;
  try {
    const value = JSON.parse(`"${match[1]}"`);
    return typeof value === 'string' && value.trim() ? value : null;
  } catch {
    return null;
  }
}

/**
 * Safely recover routing metadata (`channel`, `in_reply_to`) from a corrupt
 * outbox entry without ever inspecting or returning reply `content`.
 */
function recoverEntryMetadata(raw, parsed) {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const channel =
      typeof parsed.channel === 'string' && parsed.channel.trim() ? parsed.channel : null;
    const inReplyTo =
      typeof parsed.metadata?.in_reply_to === 'string' && parsed.metadata.in_reply_to.trim()
        ? parsed.metadata.in_reply_to
        : null;
    return { channel, inReplyTo };
  }
  if (typeof raw !== 'string' || !raw) return { channel: null, inReplyTo: null };
  // Only scan before `"content":` so reply text cannot spoof routing fields.
  const contentIdx = raw.search(/"content"\s*:/);
  const header = contentIdx === -1 ? raw : raw.slice(0, contentIdx);
  return {
    channel: decodeJsonStringMatch(header, 'channel'),
    inReplyTo: decodeJsonStringMatch(header, 'in_reply_to'),
  };
}

function isValidEntry(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    typeof entry.id === 'string' &&
    /^[\da-f-]+$/.test(entry.id) &&
    typeof entry.channel === 'string' &&
    entry.channel.trim().length > 0 &&
    typeof entry.content === 'string'
  );
}

/** Final answers are saved before delivery; neither tokens nor session IDs are saved. */
class ResponseOutbox {
  constructor({ endpoint, workspaceId, agentName, directory, prepare, send, log, onRevoked }) {
    const scope = createHash('sha256').update(JSON.stringify([endpoint, workspaceId, agentName])).digest('hex');
    this.directory = directory || path.join(os.homedir(), '.openagents', 'response-outbox', scope);
    this.quarantineDirectory = path.join(this.directory, 'quarantine');
    this.prepare = prepare;
    this.send = send;
    this.log = log;
    this.onRevoked = onRevoked;
    this.flight = null;
  }

  save(entry) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${entry.id}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    // Serialize routing metadata ahead of `content` so truncated files still
    // preserve `channel` and `in_reply_to` for recovery.
    const { id, channel, createdAt, metadata, content, ...rest } = entry;
    const ordered = { id, channel, createdAt, metadata, ...rest, content };
    // Without the retry, a scanner holding the new file for a moment lost the
    // whole reply: "EPERM: operation not permitted, rename …response-outbox…"
    // (daily errors dashboard, 2026-12-21).
    replaceFile(file, temp, JSON.stringify(ordered), { mode: 0o600 });
  }

  async enqueue(reply) {
    const createdAt = this.readEntries({ handleCorrupt: false }).reduce(
      (latest, entry) => Math.max(latest, (entry.createdAt || 0) + 1),
      Date.now(),
    );
    this.save({ ...reply, id: randomUUID(), createdAt, attempts: 0 });
    // A new reply arriving during a drain must not be left waiting for a heartbeat.
    if (this.flight) await this.flight;
    await this.flush();
  }

  flush() {
    if (this.flight) return this.flight;
    this.flight = this.drain().finally(() => { this.flight = null; });
    return this.flight;
  }

  _quarantineFile(file) {
    try {
      fs.mkdirSync(this.quarantineDirectory, { recursive: true, mode: 0o700 });
      const src = path.join(this.directory, file);
      let dest = path.join(this.quarantineDirectory, file);
      if (fs.existsSync(dest)) {
        dest = path.join(this.quarantineDirectory, `${Date.now()}-${randomUUID().slice(0, 8)}-${file}`);
      }
      fs.renameSync(src, dest);
      return true;
    } catch {
      return false;
    }
  }

  listQuarantined() {
    let files;
    try {
      files = fs.readdirSync(this.quarantineDirectory).filter(f => f.endsWith('.json'));
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    return files.sort().map(file => {
      try {
        const stat = fs.statSync(path.join(this.quarantineDirectory, file));
        return { file, size: stat.size, quarantinedAt: stat.mtimeMs };
      } catch {
        return { file, size: null, quarantinedAt: null };
      }
    });
  }

  readEntries({ handleCorrupt = false } = {}) {
    let files;
    try { files = fs.readdirSync(this.directory).filter(f => /^[\da-f-]+\.json$/.test(f)); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }

    const entries = [];
    const notices = new Map(); // channel -> in_reply_to of its first corrupt file
    for (const file of files) {
      const fullPath = path.join(this.directory, file);
      let raw;
      try {
        raw = fs.readFileSync(fullPath, 'utf8');
      } catch (e) {
        // Transient or filesystem read errors (EBUSY, EACCES, EISDIR, etc.):
        // retain the file in place for retry on the next flush.
        if (handleCorrupt) {
          const reason = e.code || e.name || 'read error';
          this.log(`Unreadable saved reply in response outbox (${file}: ${reason}); retained for recovery.`, 'error');
        }
        continue;
      }

      let parsed;
      let parseError = null;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        parseError = e;
      }

      if (!parseError && isValidEntry(parsed)) {
        entries.push(parsed);
        continue;
      }

      if (!handleCorrupt) continue;

      // Name the file and error class only: parse errors can quote reply content.
      const reason = parseError instanceof SyntaxError ? 'invalid JSON' : 'invalid entry';
      const quarantined = this._quarantineFile(file);
      this.log(
        `Unreadable saved reply in response outbox (${file}: ${reason}); ${quarantined ? 'quarantined' : 'retained'} for recovery.`,
        'error',
      );
      if (!quarantined) continue;

      // One notice per channel however many of its files were corrupt; the
      // first one found supplies the request it answers.
      const { channel, inReplyTo } = recoverEntryMetadata(raw, parsed);
      if (channel && !notices.has(channel)) notices.set(channel, inReplyTo);
    }

    for (const [channel, inReplyTo] of notices) {
      // A notice from an earlier drain that is still waiting already covers this channel.
      if (entries.some(entry => entry.recoveryNotice && entry.channel === channel)) continue;
      const recovery = {
        id: randomUUID(),
        channel,
        content: CORRUPT_REPLY_NOTICE,
        metadata: {
          status_kind: 'error',
          ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
        },
        createdAt: Date.now(),
        attempts: 0,
        // Read by drain(): a notice that cannot be delivered is dropped, never `blocked`.
        recoveryNotice: true,
      };
      // The corrupt file is already quarantined and logged. A notice that
      // cannot be written (disk full) must not stop the valid replies.
      try {
        this.save(recovery);
        entries.push(recovery);
      } catch (e) {
        this.log(`Could not queue the corrupt-reply notice (${e.code || e.name || 'write error'}); continuing with the saved replies.`, 'error');
      }
    }

    return entries.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async drain() {
    const entries = this.readEntries({ handleCorrupt: true });
    const waitingChannels = new Set();
    for (const entry of entries) {
      if (waitingChannels.has(entry.channel)) continue;
      if (entry.blocked || entry.nextAttemptAt > Date.now()) {
        waitingChannels.add(entry.channel);
        continue;
      }
      try {
        if (!entry.prepared) {
          Object.assign(entry, await this.prepare(entry), { prepared: true });
          this.save(entry);
        }
        await this.send(entry);
        fs.unlinkSync(path.join(this.directory, `${entry.id}.json`));
        if (entry.attempts) this.log(`Delivered saved reply ${entry.id} after recovery.`);
      } catch (e) {
        // A replaced session stops this adapter. Its successor can deliver the
        // saved reply with a fresh session and the SAME idempotency key.
        if (e.name === 'SessionRevokedError') {
          this.onRevoked();
          return;
        }
        const retry = isTransientNetworkError(e) && (!entry.prepared || entry.safeRetry);
        // A blocked entry holds back every later reply in its channel. The
        // notice about a corrupt file is not worth that: drop it instead.
        if (entry.recoveryNotice && !retry) {
          try { fs.unlinkSync(path.join(this.directory, `${entry.id}.json`)); } catch {}
          this.log(`Dropped the corrupt-reply notice ${entry.id}: it could not be delivered${e.status ? ` (HTTP ${e.status})` : ''}.`, 'warn');
          continue;
        }
        waitingChannels.add(entry.channel);
        entry.attempts++;
        entry.blocked = !retry;
        entry.nextAttemptAt = Date.now() + Math.min(300000, 1000 * 2 ** Math.min(entry.attempts, 8));
        this.save(entry);
        if (isLogPoint(entry.attempts)) {
          this.log(`Reply ${entry.id} saved locally: ${retry ? 'delivery will retry' : 'delivery needs attention; automatic retries paused'}${e.status ? ` (HTTP ${e.status})` : ''}.`, retry ? 'warn' : 'error');
        }
      }
    }
  }
}

module.exports = { ResponseOutbox, CORRUPT_REPLY_NOTICE };
