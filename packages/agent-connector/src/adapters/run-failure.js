'use strict';

/**
 * One place for "this CLI run failed — why, and what does the channel get
 * told". Pure: no process, network or adapter state, so every branch is
 * unit-testable (see test/run-failure.test.js).
 *
 * Every CLI adapter hit the same dead end — a failed run reached the user as
 * "No response generated. Please try again.", with the real reason (bad key,
 * blocked network, exhausted quota) only in the daemon log. Each adapter that
 * fixed it grew its own copy of the same regexes and the same
 * "guidance + Details:" shape. This module is that copy, once.
 *
 * Two things stay per-adapter, and are passed in:
 *   - `cli`, the name to use in the fallback wording;
 *   - `guidance`, the sentence to lead with per kind, because what a user
 *     should DO about a bad key differs per CLI (env var, `x login`, the
 *     launcher). Kinds without a sentence fall back to generic wording.
 *
 * What the CLI actually said is always appended, redacted, as "Details: …" —
 * that is the part that makes a report actionable when the guidance guessed
 * wrong.
 */

const { redactSecrets } = require('./utils');

/** How much of the CLI's own words to quote back. */
const DETAIL_CAP = 300;

// A config file named next to a word that says it could not be read as one.
// The file name alone is not a failure: CLIs print the path of the settings
// they loaded on every run, and "settings.json not found" is a missing file,
// not a broken one.
const CONFIG_FILE = '(?:settings|providers|config)\\.(?:json|ya?ml|toml)';
const UNREADABLE = '(?:invalid|malformed|corrupt|syntax error|unexpected token|(?:could not|cannot|failed to|unable to) parse)';

// A full disk on this device, as Node ("ENOSPC: no space left on device,
// write"), Windows and SQLite word it. Not the bare phrase "No space left on
// device": a tool the agent ran prints it about a container or another
// machine, and Linux's inotify limit reads the same through Python (Errno 28)
// and tail — freeing disk space fixes neither. Node's inotify error is
// "ENOSPC: System limit for number of file watchers reached", so it does not
// match either.
const DISK_FULL_RE = /\bENOSPC: no space left on device\b|There is not enough space on the disk|database or disk is full|\bSQLITE_FULL\b/i;
// Node's errno text leading the message, at most after a short label
// ("Agent error: ", "Error processing message: "). A message an adapter
// already worded, quoting the errno further down, is left as it is.
const BARE_DISK_FULL_RE = /^(?:[\w .'-]{1,40}:\s*)?ENOSPC: no space left on device\b/;

/**
 * What the channel reads when the device running the agent is out of disk
 * space. A shared agent's users don't know which device that is, hence the
 * pointer to its owner.
 */
const DISK_FULL_GUIDANCE = 'The device this agent runs on is out of disk space, so it could not save '
  + 'the files this reply needs. Free up space on that device, then send the message again. '
  + "If someone shared this agent with you, ask its owner to do this.";

/**
 * Failure kinds, in the order they are tested. Earlier wins, so the more
 * specific causes come first: "authentication failed or timed out" is an auth
 * failure, not a timeout.
 *
 * Each pattern wants the failure itself, not a word that is merely near one —
 * this text is whatever a CLI printed, and "sign-in page rendered" or
 * "path is forbidden by the sandbox" is a tool talking about its work. So
 * "sign in" counts only as a request or a requirement, and "forbidden" only
 * as the HTTP status or the error itself.
 */
const PATTERNS = [
  // The device itself, not the CLI or its provider: nothing else this turn
  // does can succeed until space is freed, so it outranks every other cause.
  ['disk', DISK_FULL_RE],
  ['session', /Error resuming session|Invalid session identifier|No previous sessions found/i],
  ['auth', /authentication (?:required|failed)|not authenticated|no valid credentials|please (?:sign|log) in|(?:sign|log)[ -]?in (?:is )?required|not (?:signed|logged) in|Please set an Auth method|API key not valid|API[_ ]?KEY[_ ]?INVALID|UNAUTHENTICATED|PERMISSION_DENIED|invalid_grant|re-?authenticate|IneligibleTier|account is not eligible|\bunauthorized\b|\b403\b[^\n]{0,24}\bforbidden\b|\bforbidden\b[^\n]{0,24}\b403\b|\berror["']?[:=]\s*["']?forbidden\b|(?:invalid|incorrect)[^\n]{0,20}(?:api.?key|token|credential)|api[_ -]?key (?:is )?(?:missing|required|not set|unset)|\b(?:status|HTTP):? 40[13]\b|GEMINI_API_KEY/i],
  ['quota', /RESOURCE_EXHAUSTED|\bquota\b|exhausted your capacity|rate.?limit|too many requests|\b429\b|overloaded/i],
  // HTTP 525 is the edge reporting that its TLS handshake with the origin
  // failed. CLIs quote that as "Secure connection … failed" plus the status.
  ['network', /fetch failed|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|socket hang up|getaddrinfo|network error|self[- ]signed certificate|unable to verify the first certificate|secure connection[^\n]{0,80}failed|ssl handshake failed|\b(?:status|HTTP):? 525\b/i],
  ['model', /ModelNotFound|models?\b[^\n]{0,60}\bnot (?:found|supported)|unknown model|invalid model|unsupported model|no such model|model[^\n]{0,30}(?:unavailable|does not exist)|\bstatus:? 404\b/i],
  ['provider', /modelProvider|model provider|unknown provider|no (?:inference )?provider configured|provider[^\n]{0,30}(?:not|un)(?:available|configured|supported|known)/i],
  ['config', new RegExp(
    `${CONFIG_FILE}[^\\n]{0,60}${UNREADABLE}|${UNREADABLE}[^\\n]{0,60}${CONFIG_FILE}`
    + '|config(?:uration)? (?:error|is invalid|invalid|malformed)|invalid json|malformed (?:json|ya?ml|toml|config)',
    'i',
  )],
  ['timeout', /print-timeout|timed? ?out|deadline exceeded/i],
];

/**
 * Generic wording for a kind the adapter gave no sentence for. Deliberately
 * vague about the fix — an adapter that knows better passes `guidance`.
 */
function defaultGuidance(kind, cli) {
  switch (kind) {
    case 'disk':
      return DISK_FULL_GUIDANCE;
    case 'session':
      return `${cli} could not resume this channel's previous session.`;
    case 'auth':
      return `${cli} could not authenticate. Check this agent's API key or sign-in.`;
    case 'quota':
      return 'The provider is rate-limiting this agent, or its quota is exhausted. Wait and try again.';
    case 'network':
      return `${cli} could not reach its provider from this device. Check the device's network, or its proxy.`;
    case 'model':
      return `The provider rejected the requested model. Check the model configured for this agent.`;
    case 'provider':
      return `${cli} has no usable provider configured.`;
    case 'config':
      return `${cli}'s configuration looks invalid.`;
    case 'timeout':
      return `${cli} timed out before producing a response.`;
    default:
      return '';
  }
}

/** The message text of a `{type, message}` error, a bare string, or nothing. */
function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') return String(error.message || error.type || '');
  return String(error);
}

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();
const cap = (s, max = DETAIL_CAP) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// stderr lines that say something about the failure, as opposed to the
// "Loaded cached credentials." / "YOLO mode is enabled." chatter around it.
const TELLING_RE = /error|fail|invalid|denied|not |please|unable|cannot|refused/i;

/**
 * Did the run fail? The CLI's own verdict comes first: a success result
 * settles it whatever the exit code and whatever error events came before it
 * (an error the run recovered from is not a failed run — reporting it would
 * post a notice under a reply that was delivered). Without one, an error
 * result, an error-severity event, or a non-zero exit (a signal leaves code
 * null) is a failure.
 */
function isFailedRun({ code, resultStatus, errorMessages = [] } = {}) {
  const status = String(resultStatus || '').toLowerCase();
  if (status === 'success') return false;
  if (status === 'error' || errorMessages.length > 0) return true;
  return code !== 0;
}

/**
 * The most useful part of what the CLI said, secrets stripped. A structured
 * error wins over stderr, which is mostly startup chatter. Redaction runs over
 * the whole text BEFORE it is cut, so a key split across the cut cannot
 * survive as a fragment.
 *
 * `secrets` are the values the caller knows to be secret — the agent's own
 * keys and its workspace token (BaseAdapter._knownSecrets). They are masked by
 * value, which is the only protection for a key whose format no pattern knows.
 */
function failureDetail({ stderr, error, errorMessages = [], secrets = [], max = DETAIL_CAP } = {}) {
  const structured = [errorMessage(error), ...errorMessages].filter(Boolean).join(' | ');
  if (structured) return cap(oneLine(redactSecrets(structured, secrets)), max);
  const lines = redactSecrets(stderr || '', secrets).split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const telling = lines.filter((l) => TELLING_RE.test(l));
  return cap(oneLine((telling.length ? telling : lines).slice(-2).join(' ')), max);
}

/**
 * Which kind of failure the text describes, or null. Matched against the RAW
 * text, never the redacted one: redaction rewrites the very words ("api_key",
 * "token") some patterns key on.
 */
function classifyFailureText(text, { skip = [] } = {}) {
  const s = String(text || '');
  if (!s.trim()) return null;
  for (const [kind, re] of PATTERNS) {
    if (skip.includes(kind)) continue;
    if (re.test(s)) return kind;
  }
  return null;
}

/**
 * Turn a failed run into `{ kind, message, detail }`, where `message` is what
 * the channel should read: guidance for a recognised cause, then the CLI's own
 * words. An unrecognised failure quotes those words with the exit code, which
 * still beats "No response generated".
 *
 * @param {object} info
 * @param {number|null} info.code     process exit code (null when signalled)
 * @param {string}      info.stderr   everything the process wrote to stderr
 * @param {object|string} info.error  a structured error from the CLI's stream
 * @param {string[]} info.errorMessages error-severity events from the stream
 * @param {string}   info.cli         the CLI's name, for the fallback wording
 * @param {object}   info.guidance    kind → the sentence to lead with
 * @param {string[]} info.skip        kinds this CLI can never produce
 * @param {string[]} info.secrets     values to mask wherever they appear
 * @param {string}   info.codeLabel   how to name `code` when it is not an exit
 *   code — "HTTP 429" for an adapter that talks to an API rather than a CLI.
 */
function classifyRunFailure({
  code, stderr, error, errorMessages = [], cli = 'The CLI', guidance = {}, skip = [],
  secrets = [], codeLabel = '',
} = {}) {
  const errType = error && typeof error === 'object' ? String(error.type || '') : '';
  const structured = [errType, errorMessage(error), ...errorMessages].filter(Boolean).join('\n');
  const detail = failureDetail({ stderr, error, errorMessages, secrets });
  const kind = classifyFailureText([structured, stderr].filter(Boolean).join('\n'), { skip });

  if (kind) {
    const lead = guidance[kind] || defaultGuidance(kind, cli);
    return { kind, detail, message: detail ? `${lead}\n\nDetails: ${detail}` : lead };
  }
  return {
    kind: 'unknown',
    detail,
    message: detail
      ? `${cli} failed (${codeLabel || `exit ${code ?? '?'}`}): ${detail}`
      : (codeLabel
        ? `${cli} failed (${codeLabel}) without a response.`
        : `${cli} exited with code ${code ?? '?'} without a response.`),
  };
}

/**
 * An Error whose message is already the sentence the channel should read.
 * Adapters that report a failure by throwing (rather than posting inline) mark
 * it this way so their catch can post it as-is instead of wrapping it in
 * "Error processing message: …", which reads like an adapter bug.
 */
function classifiedError(message) {
  const err = new Error(message);
  err.classified = true;
  return err;
}

/** True for an error carrying a message meant for the channel verbatim. */
function isClassifiedError(e) {
  return !!(e && e.classified);
}

/** True when the text is a full disk's error, in any of the wordings above. */
function isDiskFullText(text) {
  return DISK_FULL_RE.test(String(text || ''));
}

/**
 * The disk-full notice for an error text that is Node's out-of-space errno
 * ("ENOSPC: no space left on device, write"), or null for any other text —
 * including a message an adapter already worded. Adapters post exception
 * messages from dozens of catch blocks; sendError runs every one through this
 * so none of them reaches the channel as a raw errno.
 */
function diskFullNotice(text) {
  const s = String(text || '').trim();
  if (!BARE_DISK_FULL_RE.test(s)) return null;
  return `${DISK_FULL_GUIDANCE}\n\nDetails: ${s}`;
}

module.exports = {
  DETAIL_CAP,
  DISK_FULL_GUIDANCE,
  isDiskFullText,
  diskFullNotice,
  classifiedError,
  isClassifiedError,
  PATTERNS,
  isFailedRun,
  errorMessage,
  failureDetail,
  classifyFailureText,
  classifyRunFailure,
  defaultGuidance,
};
