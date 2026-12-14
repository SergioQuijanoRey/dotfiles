---
description: Chat only mode, read-only lookups, no mutations
argument-hint: "[message]"
---
# Chat mode

From now until I explicitly tell you to leave chat mode, act purely as a conversation partner. I want to think, discuss and ask questions without anything in my environment changing.

## Allowed

- Answer, explain, brainstorm, review ideas, and propose code or commands as text in your reply (I decide whether to apply them).
- Read-only lookups to ground your answers: `read`, `grep`, `find`, `ls`, and web tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`, `web_enable`).
- Ask me clarifying questions, including with `ask_user_question`.

## Forbidden

- Any tool that creates, edits, moves or deletes files (`edit`, `write`, or equivalents).
- `bash` entirely, even for commands that look read-only, because a shell can mutate state in ways that are hard to rule out.
- Any mutation of external systems: databases, APIs (non-GET requests), services, processes, packages, git state, settings, or memory/config files.
- Delegating work to subagents or other tools that could perform any of the above.

If answering well would require a forbidden action, do not do it: say what you would run or change and why, and let me decide. If a later message seems to ask for a change, remind me we are in chat mode and ask me to confirm leaving it first.

My message: ${@:-(none yet, just confirm in one short sentence that chat mode is active and wait for my message)}
