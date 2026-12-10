// Durable store: one SQLite file (WAL), written only inside transactions.
// sessions  - latest committed snapshot, next_seq and skipped ranges per session
// journal   - raw request text of every processed valid event, append-only (history source of truth)
// responses - original status and body per accepted seq, with the payload identity (digest + its version)
import { DatabaseSync } from "node:sqlite";

export class Store {
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, next_seq INTEGER NOT NULL, skipped TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal (session_id TEXT NOT NULL, seq INTEGER NOT NULL, raw TEXT NOT NULL, PRIMARY KEY (session_id, seq));
      CREATE TABLE IF NOT EXISTS responses (session_id TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL, digest_version INTEGER NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session_id, seq));
    `);
    this.upsertSession = this.db.prepare("INSERT INTO sessions (session_id, snapshot, next_seq, skipped) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET snapshot = excluded.snapshot, next_seq = excluded.next_seq, skipped = excluded.skipped");
    this.cursor = this.db.prepare("UPDATE sessions SET next_seq = ?, skipped = ? WHERE session_id = ?");
    this.insertJournal = this.db.prepare("INSERT INTO journal (session_id, seq, raw) VALUES (?, ?, ?)");
    this.insertResponse = this.db.prepare("INSERT INTO responses (session_id, seq, digest, digest_version, status, body) VALUES (?, ?, ?, ?, ?, ?)");
  }

  #tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
  }

  // Banking state, history entry, cursor, identity and response become durable together or not at all.
  commitEvent({ sessionId, seq, raw, digest, digestVersion, status, body, snapshot, nextSeq, skipped }) {
    this.#tx(() => {
      this.upsertSession.run(sessionId, snapshot, nextSeq, skipped);
      this.insertJournal.run(sessionId, seq, raw);
      this.insertResponse.run(sessionId, seq, digest, digestVersion, status, body);
    });
  }

  saveCursor(sessionId, nextSeq, skipped) {
    this.#tx(() => { this.cursor.run(nextSeq, skipped, sessionId); });
  }

  loadAll() {
    const sessions = this.db.prepare("SELECT session_id, snapshot, next_seq, skipped FROM sessions").all();
    const journal = this.db.prepare("SELECT session_id, seq, raw FROM journal ORDER BY session_id, seq").all();
    const responses = this.db.prepare("SELECT session_id, seq, digest, digest_version, status, body FROM responses").all();
    return { sessions, journal, responses };
  }

  close() { this.db.close(); }
}
