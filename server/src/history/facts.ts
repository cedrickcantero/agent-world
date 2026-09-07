/**
 * Reads the handful of fields a session summary needs straight out of raw transcript records,
 * whatever type of record they happen to sit on.
 *
 * WHY this exists rather than reusing parseEntry. parseEntry recognises exactly three record types
 * (user, assistant, custom-title) because that is all the LIVE tracker needs, and it returns null
 * for everything else. Measured against the real corpus, the first 64KB of a transcript is
 * dominated by the types it drops: 521 `attachment` records against 218 `queue-operation`, 140
 * `user` and 5 `assistant`. And it is the `attachment` records that carry `cwd`, `gitBranch` and
 * `timestamp`. Building summaries from parseEntry's output left cwd empty for 1 session in 10 and
 * gitBranch and model missing for 97% of them, although 105 of 110 files state a cwd in their head
 * and every one states a branch in its tail.
 *
 * So this reads the record as a bag of fields and takes whatever it finds. parseEntry is
 * deliberately NOT widened: the live tracker feeds it whole lines and depends on its narrow
 * contract. If you are tempted to "simplify" this away by teaching parseEntry about attachments,
 * read that paragraph again first.
 */

/** The fields a summary needs, taken from a raw transcript record whatever its type. */
export interface TranscriptFacts {
  at?: number;
  cwd?: string;
  gitBranch?: string;
  model?: string;
  title?: string;
}

/**
 * The facts one raw line states, or null if the line is not a JSON object.
 *
 * Never throws. Chunks are byte slices rather than line aligned, so the head of any transcript
 * larger than 64KB ends mid line and its tail begins mid line: a fragment here is the normal case,
 * not an error. A throw escaping this function once emptied the whole index in production while
 * every small fixture still passed.
 */
export function factsFromLine(line: string): TranscriptFacts | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const facts: TranscriptFacts = {};

  if (typeof rec.timestamp === 'string') {
    const at = Date.parse(rec.timestamp);
    // A record can carry an unparseable timestamp; NaN would poison every comparison downstream
    // (and a NaN startedAt makes a duration NaN), so an unreadable one counts as absent.
    if (!Number.isNaN(at)) facts.at = at;
  }
  // Empty strings count as absent throughout: an empty cwd is not a cwd, and letting one win would
  // stop a later record that states a real one from filling the field.
  if (typeof rec.cwd === 'string' && rec.cwd) facts.cwd = rec.cwd;
  if (typeof rec.gitBranch === 'string' && rec.gitBranch) facts.gitBranch = rec.gitBranch;

  // The one nested field: a model is stated on the assistant record's message, never at top level.
  const message = rec.message;
  if (message && typeof message === 'object' && !Array.isArray(message)) {
    const model = (message as Record<string, unknown>).model;
    if (typeof model === 'string' && model) facts.model = model;
  }

  // A title is the transcript's own custom-title record and nothing else, matching the spec: an
  // Entry for a user turn carries no text, so there is no first prompt to fall back to.
  if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle) {
    facts.title = rec.customTitle;
  }
  return facts;
}

const FIELDS = ['at', 'cwd', 'gitBranch', 'model', 'title'] as const;

/**
 * Folds records in order, the first non-empty value winning per field.
 *
 * Per FIELD, not per record: no single record type states all five, and taking whatever the first
 * interesting record happens to carry silently drops a branch or a model the next line states
 * plainly. Reading a chunk backwards is how a caller asks for the LAST value instead (the indexer
 * does exactly that for endedAt).
 */
export function foldFacts(lines: Iterable<string>, into: TranscriptFacts = {}): TranscriptFacts {
  const out: TranscriptFacts = { ...into };
  for (const line of lines) {
    if (!line.trim()) continue;
    const facts = factsFromLine(line);
    if (!facts) continue;
    for (const field of FIELDS) {
      if (out[field] === undefined && facts[field] !== undefined) {
        // The cast is only needed because TypeScript cannot see that out[field] and facts[field]
        // are the same field of the same interface when the key is a variable.
        (out as Record<string, unknown>)[field] = facts[field];
      }
    }
    // Every field is answered, so the rest of the chunk cannot change the outcome. A 64KB chunk is
    // hundreds of lines and this is the common case: the fields all appear near the start.
    if (FIELDS.every((f) => out[f] !== undefined)) break;
  }
  return out;
}
