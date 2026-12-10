# Night Watch: BYTE CITY Mission 01

A stateful fraud-rule banking decision API (RUET Byte City AI Hackathon). Plain JavaScript on Node.js 24, no npm dependencies.

- `GET /health` returns `200 {"status":"ok"}`.
- `POST /decide` takes one event (Problem Statement §7) and returns the decision (§8). Per night (`session_id`) it orders events by `seq`,
  replays duplicates exactly, compiles the English rules, keeps the ledger (holds, freezes, verdicts) and answers within the 8 s limit.

Public base URL: **not deployed yet** (filled in after the team-approved host is set up).

## Run it
Requires Node.js 24 (`.nvmrc`).

```sh
npm ci
npm test                                   # node:test, no network, no fixture needed
mkdir -p data && DB_PATH=./data/nightwatch.db npm start   # listens on 0.0.0.0:$PORT (default 8080)
```

`DB_PATH` is **required**. It must be a file on a persistent volume (for example `/data/nightwatch.db` on the host). Startup fails with a clear
error if it is missing or `:memory:`. Tests use in-memory SQLite on their own. Use one process only: ordering and replay assume a single writer.
Create the parent directory first (`mkdir -p data`); if it is missing the server refuses to start.

Container: `docker build -t nightwatch .`, then run with a volume mounted at `/data` and `-e DB_PATH=/data/nightwatch.db -p 8080:8080`.
The Dockerfile has not been built on the authoring machine (no Docker there).

## Replay the practice night
The practice fixture is not in git. Put the organizers' `Night_Watch_Night_0.json` at `problem_set/` and run:

```sh
node scripts/replay.mjs http://127.0.0.1:8080 problem_set/Night_Watch_Night_0.json
node scripts/replay.mjs https://<public-base-url> problem_set/Night_Watch_Night_0.json
```

It sends the seven deliveries (seq 4 before seq 3, as in the fixture's wave), compares status and every graded field with no tolerance, prints
differences by seq and path, and exits 1 on any. Session ids get a fresh suffix on each run.

## Architecture
- `src/server.js` HTTP routes, `DB_PATH` check. `src/engine.js` per-session sequencer: one shared Promise per seq, gap timer (`config.gap_timeout_ms`,
  1500 ms), strict in-order processing, SQLite commit before any reply. `src/store.js` SQLite (WAL) for state, journal and cached replies.
- `src/validation.js` envelope and event checks (400 family), payload identity (top-level `received_at` excluded). `src/json.js` lossless BigInt JSON.
- `src/lexer.js`, `parser.js`, `resolver.js`, `compiler.js` turn rule English into checked ASTs (422 on failure). `src/rules.js`, `conditions.js`,
  `features.js` evaluate rules and the 49 keyword-table features. `src/ledger.js` is the pure ledger transition (pipeline §10.2, holds, freeze, verdicts).
- `nightwatch/` and `tests/` are Iftee's original Python reference, kept for behaviour comparison only.

## Intentional assumptions
- Winning decision is the strongest matched (DECLINE > HOLD > APPROVE); reasons come only from matched rules with that decision (organizer-confirmed).
- Each missing-seq range waits `gap_timeout_ms` once; the whole contiguous range is then skipped; total wait is capped at 6000 ms from the oldest waiting
  request so replies stay under 8 s. These are implementation choices, not spec text.
- After a restart, committed replies come from disk; requests that were still waiting are lost and the client retries.
- Timestamps must be exactly `YYYY-MM-DDTHH:MM:SS+06:00`.

## Known limitations
No hidden-grader score is known. Rule English outside the published conventions fails closed with 422. Not load-tested beyond local runs.

## AI assistance and credits
- **OpenAI ChatGPT**: initial design and the first implementation (keyword registry and typed condition evaluator, Python reference).
- **Claude Code (Anthropic)**: the Node.js implementation from the JavaScript foundation onward (validation, rule parser and compiler, ledger, sequencer, SQLite store,
  server, replay harness, tests), reviewed and run by the contributors.
- Runtime dependencies: none (Node.js 24 built-ins only, including `node:sqlite`). No model or external service is called at run time.
- Organizer documents (Problem Statement, Rule Language, Rulebook) define the semantics; they and the practice fixture are not in this repository.

Do not publish before 22:00 Bangladesh time on 10 December 2026. Freeze commits and deployments at the deadline, make the repository public by 22:05,
and keep the service online and unchanged until finalists are announced.
