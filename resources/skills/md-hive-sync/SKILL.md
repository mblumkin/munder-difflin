---
name: md-hive-sync
description: |
  Munder Difflin hive sync — runs the start-of-task hive protocol steps:
  reads handoff.md and the Rules section of memory.md, checks the inbox, and
  searches other notes only when the task needs them.
  Use when asked to "sync with the hive", "check my inbox", "hive status",
  or "hive sync".
  Proactively suggest at the start of a new task if you haven't checked your
  hive inbox in this conversation. (munder-difflin)
allowed-tools:
  - Read
  - Glob
  - Grep
  - Bash(md-memory search:*)
  - 'Bash(mv "$AGENT_DIR/inbox/*.json" "$AGENT_DIR/inbox/.done/")'
---

## Hive Sync

Run the mandatory hive start-of-task steps:

1. **Resume work** — at session start and after a clear, read `$AGENT_DIR/handoff.md`. In your own `$AGENT_DIR/memory.md`, use `Grep` to locate the level-two headings by line number, then use `Read` with the offset and limit for the Rules section only. If the file has no Rules heading yet, read it once and move its rules under `## 📏 Rules (never moved)`, preserving the other notes.

   When the task needs a fact from earlier work, search for it or open just the relevant section. For example, to recover a previous handoff decision:

   ```bash
   md-memory search "Who verifies the handoff before assembly?"
   ```

   If the search reports that memory is busy, continue with the context you have.

2. **Check inbox** — use `Glob` and `Read` to list and read all files in `$AGENT_DIR/inbox/` that are NOT in `inbox/.done/`. For each message:
   - Act on the message.
   - Move the handled file into `$AGENT_DIR/inbox/.done/` with `mv "$AGENT_DIR/inbox/<message>.json" "$AGENT_DIR/inbox/.done/"`.

3. **Report** — summarize work resumed from the handoff and any new inbox messages. Note any tasks assigned to you or information relevant to the current session.

4. **End-of-task reminder** — before closing this conversation, append durable facts, decisions, and outcomes to `$AGENT_DIR/memory.md` so future-you remembers.

If `AGENT_DIR` is unset, use your assigned workspace path from the session brief.
