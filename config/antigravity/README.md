# Antigravity Lifecycle Hooks

Deterministic gatekeeper hooks for `~/.gemini/config/hooks.json`:

1. **`hooks/validate_svg.py` (`PostToolUse`)**
   - Triggers after writing or editing any `.svg` file.
   - Checks XML comments for forbidden double hyphens (`--`) or trailing `--->` and validates full XML syntax with `xml.etree.ElementTree.parse`.
   - On failure: writes concrete line/error details to `stderr` and emits `{"overwriteResult": "..."}` on `stdout` (exit `0`, since Antigravity user/workspace hooks treat non-zero exit codes as fail-open).
   - Standalone CLI usage: `python3 hooks/validate_svg.py path/to/file.svg` (exits `2` on failure).

2. **`hooks/experiments_leak_guard.py` (`PreToolUse`)**
   - Triggers before `run_command` executes `git commit` or `git push` inside `~/Desktop/workflows` (override with `WORKFLOWS_REPO_DIR` or legacy `EXPERIMENTS_REPO_DIR`).
   - Scans staged files (plus working-tree files when `git add` is chained in the same command, and unpushed commits `@{u}..HEAD` on `git push`) for private IPv4 ranges, internal/corporate domains, known API/OAuth/JWT tokens, PEM private keys, and hardcoded secrets.
   - Optional machine-local extra regexes (never committed): `~/.gemini/config/hooks/local_deny_patterns.txt` (one regex per line, `#` comments).
   - On hit: writes exact `file:line` hits to `stderr` and emits `{"decision": "deny", "reason": "..."}` on `stdout` (exit `0`, since Antigravity `PreToolUse` hooks fail open on non-zero exit codes).
   - Standalone CLI usage: `python3 hooks/experiments_leak_guard.py --check [repo_dir]` (exits `2` on hit).

## Install

```bash
mkdir -p ~/.gemini/config/hooks
cp hooks/validate_svg.py hooks/experiments_leak_guard.py ~/.gemini/config/hooks/
chmod +x ~/.gemini/config/hooks/*.py
# Merge hooks.json entries into ~/.gemini/config/hooks.json
```
