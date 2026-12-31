"""Local Codex footer. Stdio protocol based on the CLI create-statusline starter."""

import json
from pathlib import Path
import sys


URI = "ui://codexv-context/footer"
TOOL = {
    "name": "statusline",
    "title": "Codex Voice context",
    "description": "Show the active thread's current context use in the Codex footer.",
    "inputSchema": {"type": "object", "properties": {}},
    "_meta": {
        "openai/ui": {"entrypoints": [{"type": "statusline", "resourceUri": URI}]}
    },
}


def text(label, color=None):
    span = {"type": "text", "children": [label]}
    if color:
        span["props"] = {"color": color}
    return span


def render(state):
    """Use only this read's displayed thread, including on resume or compaction."""
    thread = state.get("thread") or {}
    context = (thread.get("usage") or {}).get("context") or {}
    used = context.get("used_tokens")
    if type(used) is int and used >= 0:
        count = text(f"ctx {used:,}", "red" if used > 400_000 else None)
    else:
        count = text("ctx —")

    # A custom provider owns the whole footer. Keep the default model,
    # directory and thread fields in their configured order and theme colors.
    model = thread.get("model") or {}
    name = model.get("display_name") or model.get("id")
    effort = model.get("reasoning_level")
    tier = (model.get("service_tier_display_name") or "").lower()
    detail = " ".join(filter(None, (name, effort, tier)))
    cwd = (thread.get("workspace") or {}).get("cwd") or ""
    home = str(Path.home())
    if cwd == home or cwd.startswith(home + "/"):
        cwd = "~" + cwd[len(home):]
    items = {
        "model-with-reasoning": (detail, "status-model"),
        "model": (name, "status-model"),
        "reasoning": (effort, "status-model"),
        "current-dir": (cwd, "status-path"),
        "thread-name": (thread.get("name"), "status-thread"),
        "thread-id": (thread.get("id"), "status-thread"),
        "run-state": ((thread.get("agent") or {}).get("state"), "status-state"),
        "permissions": ((thread.get("permissions") or {}).get("display_name"), "status-mode"),
        "approval-mode": ((thread.get("approval") or {}).get("policy"), "status-mode"),
        "codex-version": ((state.get("app") or {}).get("cli_version"), "status-metadata"),
        "provider": (model.get("provider"), "status-model"),
        "profile": ((state.get("config") or {}).get("profile"), "status-metadata"),
    }
    # Short terminals show only the first line of the footer. Keep the count
    # before potentially long directories and thread names.
    fields = [count]
    for key in (state.get("config") or {}).get("statusline_items", []):
        label, color = items.get(key, (None, None))
        if label:
            fields.extend([" · ", text(label, color)])
    return {"type": "text", "props": {"maxLines": 1}, "children": fields}


def respond(method, params):
    if method == "initialize":
        return {
            "protocolVersion": "2025-06-18",
            "capabilities": {"tools": {}, "resources": {}},
            "serverInfo": {"name": "codexv_context", "version": "1.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [TOOL]}
    if method == "tools/call":
        if params.get("name") != TOOL["name"]:
            raise ValueError("Unknown tool name")
        return {
            "content": [{"type": "text", "text": f"The statusline resource is {URI}."}]
        }
    if method == "resources/list":
        return {
            "resources": [
                {"name": "footer", "uri": URI, "mimeType": "application/json"}
            ]
        }
    if method == "resources/templates/list":
        return {"resourceTemplates": []}
    if method == "resources/read":
        if params.get("uri") != URI:
            raise ValueError("Unknown resource URI")
        state = (params.get("_meta") or {}).get("com.openai/codex-statusline-state") or {}
        return {
            "contents": [
                {
                    "uri": URI,
                    "mimeType": "application/json",
                    "text": json.dumps(render(state), ensure_ascii=False),
                }
            ]
        }
    raise KeyError(method)


def main():
    for line in sys.stdin.buffer:
        reply = {"jsonrpc": "2.0", "id": None}
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or not isinstance(
                request.get("method"), str
            ):
                reply["error"] = {"code": -32600, "message": "Invalid request"}
            elif "id" not in request:
                continue
            else:
                reply["id"] = request["id"]
                reply["result"] = respond(request["method"], request.get("params", {}))
        except json.JSONDecodeError:
            reply["error"] = {"code": -32700, "message": "Parse error"}
        except KeyError:
            reply["error"] = {"code": -32601, "message": "Method not found"}
        except (TypeError, ValueError, AttributeError):
            reply["error"] = {"code": -32602, "message": "Invalid parameters"}
        print(json.dumps(reply), flush=True)


if __name__ == "__main__":
    main()
