# NightWatch Core — BYTE CITY Mission 01

An in-progress implementation of the Night Watch API challenge. This initial
commit contains the pure, deterministic keyword/feature registry and typed
condition evaluator. It is **not yet a runnable HTTP service**; the compiler,
session sequencer, ledger, validation, server and deployment remain to build.

## First verification
Node.js 24, no dependencies. All JSON integers are BigInt (`src/json.js`).
```sh
npm test      # node:test
npm start     # binds 0.0.0.0:$PORT (default 8080); GET /health
```
The Python starter in `nightwatch/` and `tests/` is kept as a behavioral reference only.

To also verify the official Night 0 feature values, extract the supplied
contest ZIP into the repository root so that
`problem_set/Night_Watch_Night_0.json` exists. Contest source documents and
practice data are ignored by git.

## Architecture
- `nightwatch/features.py`: closed-world keyword table (49 history features,
  8 built-in facts, documented event fields), pure pre-event feature reads.
- `nightwatch/conditions.py`: recursive typed condition evaluator.
- `tests/test_core.py`: initial unit tests, including official practice facts
  when the supplied file is available.

## AI assistance and credits
Initial design and implementation assisted by OpenAI ChatGPT during the
contest build window. Update this section to name all assistants, runtime
models, frameworks, dependencies and external services actually used.
The organizers' Night Watch specification and keyword table define semantics.

Do not publish before 22:00 Bangladesh time on 10 December 2026. Freeze all
commits and deployments at the submission deadline, then make the repository
public by 22:05 as instructed; keep the service online and unchanged until
finalists are announced.
