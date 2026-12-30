Requires a reachable **agy-scout** server, a carpool invite code (`AGYS-XXXX-XXXX-XXXX`), and your Google member email. Runs a resident background worker while Cindy is open.

Only anonymized token usage statistics (`session_hash`, step index, timestamp, model, token counts) are uploaded—never conversation text, tool arguments, or file paths. Records from other Google accounts are filtered out locally. Optional official quota sync executes local read-only `agy usage --json` only when enabled or triggered manually.

Open **AGY Scout** from the left sidebar for the full dashboard, click the status bar item for a quick popover, or configure your three onboarding fields in Plugin Settings. You can also ask in chat:

> "How much AGY quota do I have left this week, and when do the pools reset?"
