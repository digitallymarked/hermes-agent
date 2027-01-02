"""The ``terminal`` tool's model-facing schema."""

from __future__ import annotations


def terminal_schema(description: str, foreground_max: int) -> dict:
    return {
        "name": "terminal",
        "description": description,
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "background": {
                    "type": "boolean",
                    "description": "Only for commands that must keep running after this call returns; returns a session_id.",
                    "default": False
                },
                "timeout": {
                    "type": "integer",
                    "description": f"Max seconds (default 180, foreground max {foreground_max}). Finishing early returns at once, so set it generously. Above {foreground_max}s the command runs as a tracked background process with notify_on_complete=true (the result says so; do not re-run it).",
                    "minimum": 1
                },
                "workdir": {
                    "type": "string",
                    "description": "Absolute working directory for this command only."
                },
                "pty": {
                    "type": "boolean",
                    "description": "With background=true: pseudo-terminal for interactive CLIs (REPLs, coding agents); drive it with process_manage write/submit. Local backend only.",
                    "default": False
                },
                "notify": {
                    "description": "With background=true. true: one notification on exit; use it for anything that ends (builds, tests, deploys), or the job runs silently. ['pattern', ...]: notify when a line matches, only for one-shot readiness on processes that never exit; rate-limited. Omit for servers/daemons.",
                    "anyOf": [
                        {"type": "boolean"},
                        {"type": "array", "items": {"type": "string"}}
                    ]
                },
                "kind": {
                    "type": "string",
                    "enum": ["job", "service"],
                    "description": "With background=true, always say which. job: ends by itself (build, tests, download); the chat shows as working until it does. service: stays up until stopped (dev server, watcher, tunnel, database); it may be stopped once the user is done with the chat. Independent of notify.",
                },
                "label": {
                    "type": "string",
                    "description": "With background=true: 2-5 words that tell the user what this is ('Shop preview', 'Client tunnel'). They see it in their list of running processes instead of the command.",
                },
                "address": {
                    "type": "string",
                    "description": "Where a service will answer, when you know it: its URL ('http://localhost:3000') or host:port. Shown to the user as a link.",
                },
                "ready": {
                    "type": "string",
                    "description": "With kind=job, for one command that builds and then serves: text of the output line that means it is up (e.g. 'Local:'). From that line on it is a service; ending before it is a failure.",
                },
                "heartbeat": {
                    "type": "integer",
                    "minimum": 0,
                    "default": 0,
                    "description": "With background=true: also notify every N seconds (min 60) with new output; quiet ticks are skipped. For bounded jobs you must react to mid-run, never servers. Implies notify=true; 0 = off.",
                },
                "persist_on_release": {
                    "type": "boolean",
                    "default": False,
                    "description": "With background=true: survive session end, /new, compression and other cleanup (not host exit). Only for jobs the user explicitly wants to outlive the conversation."
                }
                # Legacy aliases (unadvertised, still accepted): notify_on_complete
                # (bool) and watch_patterns (list). notify=true|[...] maps onto
                # them in the dispatch wrapper; explicit notify wins on conflict.
            },
            "required": ["command"]
        }
    }
