#!/usr/bin/env python3
"""Forward main Codex TUI lifecycle events to the local voice engine."""

import json
import os
import socket
import subprocess
import sys


def is_wrapped_codex(wrapper_pid):
    """A nested CLI inherits env, but its nearest Codex isn't our direct child."""
    pid = os.getppid()
    while pid > 1 and pid != wrapper_pid:
        row = subprocess.check_output(
            ["/bin/ps", "-p", str(pid), "-o", "ppid=,comm="], text=True, timeout=0.5,
        ).strip().split(maxsplit=1)
        if len(row) != 2:
            return False
        parent = int(row[0])
        if os.path.basename(row[1]) == "codex":
            return parent == wrapper_pid
        pid = parent
    return False


def hook_message(event):
    scope = {"convId": event.get("session_id")}
    if not isinstance(scope["convId"], str) or not scope["convId"]:
        return None
    match event.get("hook_event_name"):
        case "SessionStart":
            return {"cmd": "hook_session_start", **scope}
        case "UserPromptSubmit":
            return {"cmd": "hook_pre_invocation", "prompt": event.get("prompt"), **scope}
        case "Stop":
            turn = event.get("turn_id")
            text = event.get("last_assistant_message")
            if isinstance(turn, str) and turn and isinstance(text, str) and text.strip():
                return {"cmd": "hook_stop", "turnKey": turn, "text": text, **scope}
    return None


def main():
    sock = os.environ.get("VOICE_HUB_SOCK")
    if not sock:
        return
    try:
        if not is_wrapped_codex(int(os.environ["VOICE_HUB_WRAPPER_PID"])):
            return
        message = hook_message(json.load(sys.stdin))
        if message:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                client.settimeout(0.5)
                client.connect(sock)
                client.sendall(json.dumps(message).encode("utf-8") + b"\n")
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        # Losing audio must never interrupt the Codex turn.
        pass


if __name__ == "__main__":
    main()
    print("{}")
