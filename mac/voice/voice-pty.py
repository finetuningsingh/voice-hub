#!/usr/bin/env python3
"""Run the interactive Codex terminal with the Voice Hub speech engine.

Ctrl+X toggles dictation. Enter sends, Esc cancels, and Ctrl+G stops
playback. Ctrl+T toggles speech, Ctrl+] toggles hands-free input, and
Ctrl+R or F8 replays the latest spoken reply.
"""

import errno
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import time
import tty
import unicodedata


def get_winsize(fd: int) -> tuple[int, int]:
    try:
        res = fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\x00" * 8)
        rows, cols, _, _ = struct.unpack("HHHH", res)
        return (rows or 24, cols or 80)
    except Exception:
        return (24, 80)


def set_winsize(fd: int, rows: int, cols: int) -> None:
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except Exception:
        pass


CSI_U_RE = re.compile(rb"^\x1b\[(\d+)(?::(\d*))?(?::\d+)*;(\d+)(?::(\d+))?(?:;[\d:]+)?u$")
CSI_U_SIMPLE_RE = re.compile(rb"^\x1b\[(\d+)u$")
MODIFY_OTHER_RE = re.compile(rb"^\x1b\[27;(\d+);(\d+)~$")
PARTIAL_CSI_RE = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*|O)?\Z")
# An OSC, DCS, APC, PM or SOS string that has not reached its BEL or ST yet.
PARTIAL_STRING_RE = re.compile(rb"\x1b[\]P_^X][^\x07\x1b]*\x1b?\Z")
PARTIAL_UTF8_RE = re.compile(rb"(?:[\xc2-\xdf]|[\xe0-\xef][\x80-\xbf]?|[\xf0-\xf4][\x80-\xbf]{0,2})\Z")
TOKEN_RE = re.compile(
    rb"\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\)"  # OSC/DCS/APC/PM/SOS replies
    rb"|\x1b\[[0-?]*[ -/]*[@-~]"            # CSI (Kitty, arrows, mouse, focus, bracketed paste)
    rb"|\x1bO."                              # SS3
    # Alt/Option+key (Esc prefix), never a bare Esc. Option+[, Option+] and
    # Option+Shift+O land here when no longer sequence follows them.
    rb"|\x1b[^\x1b\x80-\xff]"
    rb"|\x1b"                                # bare Esc
    rb"|[\xc2-\xf4][\x80-\xbf]+"             # multi-byte UTF-8 char
    rb"|.",                                  # single byte
    re.DOTALL,
)
TERMINAL_NOISE_RE = re.compile(
    rb"^(?:\x1b\[[IO]"                               # focus in and out
    rb"|\x1b\[[<=>?][0-?]*[ -/]*[@-~]"              # reports with a private marker: mouse, modes, Kitty flags
    rb"|\x1b\[M...|\x1b\[[\d;?]*[Rc]"               # legacy mouse, cursor position, device attributes
    rb"|\x1b\[\d+(?:;\d+)*(?:[nt]|\$y)"             # DSR (0n), window/cell/in-band resize (t), ANSI DECRPM ($y)
    rb"|\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\))$",  # finished OSC/DCS/APC/PM/SOS replies
    re.DOTALL,
)


def tokenize_input(raw: bytes) -> list[bytes]:
    """Split a raw stdin read into individual keystroke/escape tokens."""
    return TOKEN_RE.findall(raw)


def is_terminal_noise(tok: bytes) -> bool:
    """Focus in/out, mouse reports, and terminal query replies never edit the prompt."""
    return bool(TERMINAL_NOISE_RE.match(tok))


def classify_hotkey(raw: bytes) -> str | None:
    """
    Recognize hotkeys across legacy control bytes, Kitty CSI u protocol
    (including :1 press / :2 repeat / :3 release event suffixes), and xterm
    modifyOtherKeys. Returns a logical hotkey name, 'ignore_release', or None.
    """
    if raw == b"\x18":
        return "ctrl+x"
    if raw == b"\x07":
        return "ctrl+g"
    if raw == b"\x14":
        return "ctrl+t"
    if raw == b"\x12":
        return "ctrl+r"
    if raw == b"\x1d":
        return "ctrl+]"
    if raw in (b"\r", b"\n"):
        return "enter"
    if raw == b"\x1b":
        return "esc"
    if raw == b"\x03":
        return "ctrl+c"
    if raw in (b"\x1b[19~", b"\x1b[19;1~"):
        return "f8"

    m = CSI_U_SIMPLE_RE.match(raw)
    if m:
        cp = int(m.group(1))
        if cp == 13:
            return "enter"
        if cp == 27:
            return "esc"
        return None

    m = CSI_U_RE.match(raw)
    if m:
        cp = int(m.group(1))
        mod = int(m.group(3))
        evt = int(m.group(4)) if m.group(4) else 1
        base_mod = (mod - 1) & 0x0F  # strip CapsLock (64) / NumLock (128) bits
        ctrl_only = base_mod == 4  # Ctrl bit without Alt/Shift/Super
        no_mod = base_mod == 0
        key = None
        if ctrl_only:
            if cp in (120, 88):
                key = "ctrl+x"
            elif cp in (103, 71):
                key = "ctrl+g"
            elif cp in (116, 84):
                key = "ctrl+t"
            elif cp in (114, 82):
                key = "ctrl+r"
            elif cp == 93:
                key = "ctrl+]"
            elif cp in (99, 67):
                key = "ctrl+c"
        elif no_mod:
            if cp == 13:
                key = "enter"
            elif cp == 27:
                key = "esc"
        if key:
            if evt != 3:
                return key
            # The voice hotkeys never reach Codex, so neither do their releases.
            # Enter, Esc and Ctrl+C usually do: their release follows the press.
            return f"release:{key}" if key in ("enter", "esc", "ctrl+c") else "ignore_release"
        return None

    m = MODIFY_OTHER_RE.match(raw)
    if m:
        mod = int(m.group(1))
        cp = int(m.group(2))
        base_mod = (mod - 1) & 0x0F
        ctrl_only = base_mod == 4
        if ctrl_only:
            if cp in (120, 88):
                return "ctrl+x"
            if cp in (103, 71):
                return "ctrl+g"
            if cp in (116, 84):
                return "ctrl+t"
            if cp in (114, 82):
                return "ctrl+r"
            if cp == 93:
                return "ctrl+]"
            if cp in (99, 67):
                return "ctrl+c"
        elif base_mod == 0 and cp == 13:
            return "enter"
        elif base_mod == 0 and cp == 27:
            return "esc"
    return None


def decode_simple_char(raw: bytes) -> str | None:
    """Decode a single typed printable ASCII char or backspace (legacy or CSI u)."""
    if raw in (b"\x7f", b"\x08"):
        return "\x7f"
    if len(raw) == 1 and 0x20 <= raw[0] <= 0x7E:
        return chr(raw[0])
    m = CSI_U_SIMPLE_RE.match(raw)
    if m:
        cp = int(m.group(1))
        if cp == 127 or cp == 8:
            return "\x7f"
        if 0x20 <= cp <= 0x7E:
            return chr(cp)
    m = CSI_U_RE.match(raw)
    if m:
        cp = int(m.group(1))
        shifted_cp = int(m.group(2)) if m.group(2) else None
        mod = int(m.group(3))
        evt = int(m.group(4)) if m.group(4) else 1
        if evt == 3:
            return ""  # ignore key release
        base_mod = (mod - 1) & 0x0F  # ignore CapsLock/NumLock bits
        if base_mod in (0, 1):  # unshifted or shifted printable char
            if cp in (127, 8) and base_mod == 0:
                return "\x7f"
            if base_mod == 1 and shifted_cp is not None:
                cp = shifted_cp
            elif base_mod == 1 and 0x61 <= cp <= 0x7A:
                cp -= 32
            if 0x20 <= cp <= 0x7E:
                return chr(cp)
    return None


# Terminal navigation keys that leave the prompt text unchanged.
PASSIVE_KEY = re.compile(rb"[\x0f\x0c]|\x1b\[(?:Z|[56]~|(?:111|108);5(?::[12])?u|9;2(?::[12])?u)")
ARROW_KEY = re.compile(rb"\x1b(?:O|\[(?:1;(\d+)(?::([123]))?)?)([ABCD])$")
ARROW_NAMES = {b"A": "up", b"B": "down", b"C": "right", b"D": "left"}
HOME_KEY_RE = re.compile(rb"^(?:\x01|\x1b\[(?:H|1~|7~|1;(?:1|9)(?::[12])?H|1;9(?::[12])?D)|\x1bOH)$")
END_KEY_RE = re.compile(rb"^(?:\x05|\x1b\[(?:F|4~|8~|1;(?:1|9)(?::[12])?F|1;9(?::[12])?C)|\x1bOF)$")
DEL_KEY_RE = re.compile(rb"^(?:\x04|\x1b\[3(?:;(\d+)(?::([123]))?)?~)$")


def is_ctrl_u(tok: bytes) -> bool:
    if tok == b"\x15":
        return True
    m = CSI_U_RE.match(tok)
    if m and int(m.group(1)) in (117, 85) and ((int(m.group(3)) - 1) & 0x0F) == 4:
        return (int(m.group(4)) if m.group(4) else 1) != 3
    m = MODIFY_OTHER_RE.match(tok)
    return bool(m and int(m.group(2)) in (117, 85) and ((int(m.group(1)) - 1) & 0x0F) == 4)


def line_edit_action(tok: bytes) -> str | None:
    """Recognize unambiguous single-line cursor/delete keys (legacy and Kitty CSI u)."""
    if HOME_KEY_RE.match(tok):
        return "home"
    if END_KEY_RE.match(tok):
        return "end"
    if tok == b"\x0b":
        return "kill_end"
    dm = DEL_KEY_RE.match(tok)
    if dm:
        if dm.group(2) == b"3":
            return "release"
        if dm.group(1) and ((int(dm.group(1)) - 1) & 0x0F) != 0:
            return None
        return "delete"
    m = CSI_U_RE.match(tok)
    if m:
        cp = int(m.group(1))
        base_mod = (int(m.group(3)) - 1) & 0x0F
        evt = int(m.group(4)) if m.group(4) else 1
        if base_mod == 4:
            if cp in (97, 65):
                return "release" if evt == 3 else "home"
            if cp in (101, 69):
                return "release" if evt == 3 else "end"
            if cp in (100, 68):
                return "release" if evt == 3 else "delete"
            if cp in (107, 75):
                return "release" if evt == 3 else "kill_end"
    return None


def navigation_key(tok):
    if tok in (b"\t", b"\x1b[9u"):
        return "tab"
    m = CSI_U_RE.match(tok)
    if m and int(m.group(1)) == 9 and ((int(m.group(3)) - 1) & 0x0F) == 0:
        return "release" if m.group(4) == b"3" else "tab"
    if tok == b"\x1b[Z":
        return "up"
    arrow = ARROW_KEY.fullmatch(tok)
    if arrow:
        if arrow[1] and ((int(arrow[1]) - 1) & 0x0F) != 0:
            return None
        return "release" if arrow[2] == b"3" else ARROW_NAMES[arrow[3]]
    return None


class PromptLine:
    """Track the child editor's text and cursor while its contents are known."""

    def __init__(self):
        self.reset()

    def reset(self, known=True):
        self.known = known
        self.text = ""
        self.cursor = 0

    def insert(self, text):
        if self.known:
            self.text = self.text[:self.cursor] + text + self.text[self.cursor:]
            self.cursor += len(text)

    def paste(self, tok):
        """Pasted bytes are text. Anything but a printable character ends tracking."""
        if len(tok) == 1 and 0x20 <= tok[0] <= 0x7E:
            self.insert(chr(tok[0]))
        elif tok[0] >= 0xC2:
            self.insert(tok.decode("utf-8", errors="surrogateescape"))
        else:
            self.reset(known=False)

    def edit(self, tok):
        if not self.known:
            return tok
        nav = navigation_key(tok)
        if nav == "release":
            return tok
        ch = decode_simple_char(tok)
        if ch == "" or PASSIVE_KEY.fullmatch(tok):  # Kitty key release, or no edit
            return tok
        action = line_edit_action(tok)
        if action == "release":
            return tok
        if action == "home":
            self.cursor = 0
        elif action == "end":
            self.cursor = len(self.text)
        elif action == "delete":
            if self.cursor < len(self.text):
                self.text = self.text[:self.cursor] + self.text[self.cursor + 1:]
        elif action == "kill_end":
            self.text = self.text[:self.cursor]
        elif nav == "left":
            self.cursor = max(0, self.cursor - 1)
        elif nav == "right":
            self.cursor = min(len(self.text), self.cursor + 1)
        elif ch == "\x7f":
            if self.cursor:
                self.text = self.text[:self.cursor - 1] + self.text[self.cursor:]
                self.cursor -= 1
        else:
            if ch is None and tok[0] >= 128:
                ch = tok.decode("utf-8", errors="surrogateescape")
            if ch is None:
                self.reset(known=False)
            else:
                self.text = self.text[:self.cursor] + ch + self.text[self.cursor:]
                self.cursor += len(ch)
        return tok


def write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
            if n <= 0:
                break
            view = view[n:]
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                time.sleep(0.005)
                continue
            break


OUT_STRING_START = re.compile(rb"\x1b[\]P_^X]")
OUT_STRING_END = re.compile(rb"[\x07\x1b]")
OUT_INCOMPLETE = re.compile(
    rb"(?:\x1b(?:\[[0-?]*[ -/]*|[ -/]*)?"                                   # Esc, unfinished CSI or nF
    rb"|[\xc2-\xdf]|[\xe0-\xef][\x80-\xbf]?|[\xf0-\xf4][\x80-\xbf]{0,2})\Z"  # unfinished UTF-8 character
)


def output_position(data: bytes, in_string: bool) -> tuple[bool, bytes]:
    """
    Follow the child's output far enough to know whether it has stopped inside
    an escape sequence or a character. `data` is the unfinished tail of the
    previous read followed by the new read. Returns (inside an OSC/DCS-style
    string, unfinished tail to carry into the next call). Output is at a safe
    point when both are empty.
    """
    pos = 0
    while True:
        if in_string:
            # BEL or ST ends a string. Any other Esc abandons it for a new sequence.
            end = OUT_STRING_END.search(data, pos)
            if not end:
                return True, b""
            if end[0] == b"\x1b" and end.end() == len(data):
                return True, b"\x1b"
            if end[0] == b"\x07":
                pos = end.end()
            elif data[end.end():end.end() + 1] == b"\\":
                pos = end.end() + 1
            else:
                pos = end.start()
        start = OUT_STRING_START.search(data, pos)
        if not start:
            tail = OUT_INCOMPLETE.search(data, pos)
            return False, tail[0] if tail else b""
        pos = start.end()
        in_string = True


def set_terminal_title(stdout_fd: int, text: str, title_name: str = "Codex") -> None:
    """
    Display transient voice status in the terminal tab/window title (OSC 0)
    instead of drawing onto row 1 of the text grid, so inline scrollback
    never accumulates repeated cyan status stripes when Codex outputs lines.
    """
    clean = (text or "").replace("\x07", "").replace("\x1b", "").strip()
    title = f"{clean} — {title_name}" if clean else title_name
    seq = f"\x1b]0;{title[:120]}\x07".encode("utf-8", errors="replace")
    write_all(stdout_fd, seq)


def main(host) -> None:
    engine_flags, codex_bin, codex_args = host.parse_args(sys.argv[1:])
    if not sys.stdin.isatty() or not sys.stdout.isatty() or host.bypass(codex_args):
        os.execvp(codex_bin, [codex_bin, *codex_args])

    node_bin = shutil.which("node") or "/opt/homebrew/bin/node"
    sock_dir = tempfile.mkdtemp(prefix="vh-", dir="/tmp")
    sock_path = os.path.join(sock_dir, f"v-{os.getpid()}.sock")

    # The engine must not hold the terminal: Node puts the terminal modes it
    # found at start-up back when it exits, which would undo raw mode here.
    engine_proc = subprocess.Popen(
        [node_bin, host.engine_path, sock_path, *engine_flags],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )

    # Connect once the engine is listening. The socket path appears when the
    # engine binds it, a moment before it accepts connections, so one attempt
    # made as soon as the path exists can be refused.
    ipc_sock = None
    ready_deadline = time.monotonic() + 3.0
    while ipc_sock is None and time.monotonic() < ready_deadline and engine_proc.poll() is None:
        candidate = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            candidate.connect(sock_path)
            candidate.setblocking(False)
            ipc_sock = candidate
        except OSError:
            candidate.close()
            time.sleep(0.02)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()

    def send_engine(payload: dict) -> None:
        if not ipc_sock:
            show_engine_stopped()
            return
        if state["abandoned"]:
            # It has not answered a stop key. A command sent now would wait in
            # its socket and run whenever it wakes up, long after the key.
            show_notice("⚠️ voice engine not responding")
            return
        try:
            ipc_sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        except Exception:
            pass

    def request_title(text: str) -> None:
        """Set the window title as soon as Codex's output is between sequences."""
        if state["title_pending"] is None:
            state["title_since"] = time.monotonic()  # the wait runs from the first title held back
        state["title_pending"] = text
        flush_title()

    def flush_title() -> None:
        # A title written inside one of Codex's escape sequences would cut that
        # sequence in two and leave its tail on the screen as text. Half a
        # second is this wrapper's limit for waiting on an unfinished one.
        if state["title_pending"] is None:
            return
        if state["out_unsafe"] and time.monotonic() - state["title_since"] < 0.5:
            return
        set_terminal_title(stdout_fd, state["title_pending"], host.name)
        state["title_pending"] = None

    def show_notice(text: str) -> None:
        state["banner_text"] = text
        state["banner_expires"] = time.monotonic() + 6.0
        request_title(text)

    def show_engine_stopped() -> None:
        show_notice("Voice engine stopped. Start a new session to restore voice.")

    def leave_recording() -> None:
        """Hand the keyboard back to Codex and keep the dictated words."""
        state["recording"] = False
        state["end_requested"] = 0.0

    def engine_lost() -> None:
        """
        Without the engine no event can end recording mode, and recording mode
        withholds every key from Codex. Hand the keyboard back at once and leave
        the words already in the prompt where they are.
        """
        nonlocal ipc_sock
        try:
            ipc_sock.close()
        except Exception:
            pass
        ipc_sock = None
        leave_recording()
        state["speaking"] = False
        state["abandoned"] = False
        show_engine_stopped()

    def engine_unresponsive() -> None:
        """
        The user asked to end the recording and the engine has not answered.
        Stop waiting for it. Whatever it sends later for this dictation is
        ignored, so nothing is typed twice.
        """
        leave_recording()
        state["abandoned"] = True
        show_notice("⚠️ voice engine not responding (words kept in prompt)")

    def shown(text: str) -> str:
        """Dictated text as it appears in the prompt, after any separating space."""
        text = unicodedata.normalize("NFC", text or "")
        # Half of a surrogate pair cannot be written as UTF-8.
        text = text.encode("utf-8", errors="replace").decode("utf-8")
        return state["live_lead"] + text if text else ""

    orig_termios = termios.tcgetattr(stdin_fd)

    master_fd, slave_fd = pty.openpty()
    rows, cols = get_winsize(stdin_fd)
    set_winsize(master_fd, rows, cols)
    set_winsize(slave_fd, rows, cols)

    child_env = os.environ.copy()
    host.prepare_child(child_env, sock_path)
    codex_args = host.launch_args(codex_args)

    def child_preexec() -> None:
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except Exception:
            pass

    child_proc = subprocess.Popen(
        [codex_bin, *codex_args],
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        env=child_env,
        preexec_fn=child_preexec,
        close_fds=True,
    )
    os.close(slave_fd)

    state = {
        "recording": False,
        "speaking": False,
        "banner_text": "",
        "banner_expires": 0.0,
        "live_lead": "",
        "end_requested": 0.0,   # when a key asked the engine to end the recording
        "abandoned": False,     # that request went unanswered
        "title_pending": None,
        "title_since": 0.0,
        "out_string": False,    # Codex's output is inside an OSC/DCS-style string
        "out_unsafe": False,    # Codex's output stopped inside a sequence or character
    }
    out_carry = b""
    kept_presses = set()        # Enter, Esc, Ctrl+C presses that did not reach Codex
    prompt = PromptLine()
    pasting = None  # None outside a bracketed paste, else whether it is forwarded
    pty_write_buf = bytearray()
    pending_submit_at = 0.0
    input_tail = b""
    escape_deadline = 0.0
    ipc_buf = bytearray()

    def queue_pty(data: bytes) -> None:
        """
        Queue bytes for non-blocking multiplexed write to master_fd.
        Prevents macOS 1024-byte PTY kernel-buffer deadlocks on large prompt
        updates/deletes while keeping master_fd reads flowing continuously.
        """
        if data:
            pty_write_buf.extend(data)

    send_engine({"cmd": "subscribe"})

    def host_inject(text, submit):
        """Codex only: one literal paste, never a series of editor shortcuts."""
        nonlocal pending_submit_at
        if not text:
            return
        if not host.ready:
            send_engine({"cmd": "banner", "text": "Codex is busy. Dictation saved to last-draft.txt", "sound": "error"})
            return
        # No spoken slash or shell commands, and never finish one already
        # present in the draft. Leave those cases to manual review.
        auto_send = submit and prompt.known and not (
            text.lstrip().startswith(("/", "!")) or prompt.text.lstrip().startswith(("/", "!"))
        )
        queue_pty(b"\x1b[200~" + text.encode("utf-8") + b"\x1b[201~")
        prompt.insert(text)
        if auto_send:
            pending_submit_at = time.monotonic() + 0.09
        elif submit:
            send_engine({"cmd": "host_draft", "text": text})
            send_engine({"cmd": "banner", "text": "Not sent. It is waiting in Codex's prompt", "sound": "error"})

    def on_winch(_signum, _frame) -> None:
        nonlocal rows, cols
        rows, cols = get_winsize(stdin_fd)
        set_winsize(master_fd, rows, cols)
        try:
            os.killpg(os.getpgid(child_proc.pid), signal.SIGWINCH)
        except Exception:
            pass

    signal.signal(signal.SIGWINCH, on_winch)

    exit_code = 0
    try:
        tty.setraw(stdin_fd)
        os.set_blocking(master_fd, False)

        while True:
            if child_proc.poll() is not None:
                # Drain any remaining output from Codex
                try:
                    while True:
                        chunk = os.read(master_fd, 4096)
                        if not chunk:
                            break
                        write_all(stdout_fd, chunk)
                except OSError:
                    pass
                exit_code = child_proc.returncode or 0
                break

            now = time.monotonic()

            # Expire non-persistent toast title
            if state["banner_text"] and state["banner_expires"] and now >= state["banner_expires"]:
                state["banner_text"] = ""
                state["banner_expires"] = 0.0
                request_title("")
            flush_title()

            # Three seconds is this wrapper's limit for the engine to end a
            # recording once asked. The engine's own wait for final words is 0.75 s.
            if state["recording"] and state["end_requested"] and now - state["end_requested"] > 3.0:
                engine_unresponsive()

            watch_fds = [stdin_fd, master_fd]
            if ipc_sock:
                watch_fds.append(ipc_sock)
            write_fds = [master_fd] if pty_write_buf else []

            try:
                rlist, wlist, _ = select.select(watch_fds, write_fds, [], 0.04)
            except InterruptedError:
                continue

            # Always drain master_fd reads FIRST so Codex's PTY output buffer never backs up
            if master_fd in rlist:
                try:
                    chunk = os.read(master_fd, 8192)
                    if chunk:
                        write_all(stdout_fd, chunk)
                        phases = host.read_status(chunk)
                        for phase in phases:
                            send_engine({"cmd": "host_ready", "phase": phase.decode("ascii"),
                                         "ready": phase in (b"idle", b"done")})
                        if pending_submit_at and any(s in (b"blocked", b"error", b"clear") for s in phases):
                            pending_submit_at = 0.0
                            send_engine({"cmd": "banner", "text": "Codex needs attention. Voice draft not sent.", "sound": "error"})
                        state["out_string"], out_carry = output_position(out_carry + chunk, state["out_string"])
                        state["out_unsafe"] = state["out_string"] or bool(out_carry)
                        flush_title()
                except OSError as e:
                    if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EIO):
                        raise

            # Drain up to 256 bytes per turn to master_fd without ever blocking the loop
            if master_fd in wlist and pty_write_buf:
                try:
                    n = os.write(master_fd, bytes(pty_write_buf[:256]))
                    if n > 0:
                        del pty_write_buf[:n]
                except OSError as e:
                    if e.errno not in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                        pty_write_buf.clear()

            # Observe the latest Codex status before sending the composer
            # shortcut, and let real keyboard input take precedence.
            if (host.ready and pending_submit_at and not pty_write_buf
                    and stdin_fd not in rlist and time.monotonic() >= pending_submit_at):
                pending_submit_at = 0.0
                queue_pty(host.submit_key)
                prompt.reset()

            if ipc_sock and ipc_sock in rlist:
                try:
                    data = ipc_sock.recv(8192)
                    if not data:
                        engine_lost()
                    else:
                        # Decode whole lines only. A read can end inside a
                        # multi-byte character.
                        ipc_buf += data
                        while b"\n" in ipc_buf:
                            line, _, rest = bytes(ipc_buf).partition(b"\n")
                            ipc_buf = bytearray(rest)
                            try:
                                evt = json.loads(line)
                            except Exception:
                                continue
                            if not isinstance(evt, dict):
                                continue
                            etype = evt.get("event")
                            if etype in ("live_text", "inject", "preserve_live", "cancel_live") and state["abandoned"]:
                                # The end of a dictation this wrapper stopped waiting for.
                                state["abandoned"] = etype == "live_text"
                                continue
                            if etype == "state":
                                was_recording = state["recording"]
                                state["recording"] = bool(evt.get("recording")) and not state["abandoned"]
                                state["speaking"] = bool(evt.get("speaking"))
                                if not state["recording"]:
                                    state["end_requested"] = 0.0
                                if state["recording"] and not was_recording:
                                    # Separate dictation from text already in the editor.
                                    before = prompt.text[:prompt.cursor] if prompt.known else ""
                                    state["live_lead"] = " " if before and not before[-1].isspace() else ""
                            elif etype == "preserve_live":
                                host_inject(shown(evt.get("text")), False)
                            elif etype == "banner":
                                txt = evt.get("text") or ""
                                if txt:
                                    state["banner_text"] = txt
                                    ttl = int(evt.get("ttlMs") or 0)
                                    state["banner_expires"] = 0.0 if evt.get("persist") else (time.monotonic() + ttl / 1000.0)
                                    request_title(txt)
                                else:
                                    state["banner_text"] = ""
                                    state["banner_expires"] = 0.0
                                    request_title("")
                            elif etype == "inject":
                                text = shown(evt.get("text"))
                                submit = bool(evt.get("submit"))
                                host_inject(text, submit)
                                state["live_lead"] = ""
                except BlockingIOError:
                    pass
                except OSError:
                    engine_lost()

            if stdin_fd in rlist or (input_tail and time.monotonic() >= escape_deadline):
                raw = input_tail
                input_tail = b""
                if stdin_fd in rlist:
                    try:
                        raw += os.read(stdin_fd, 1024)
                    except InterruptedError:
                        input_tail = raw
                        continue
                    # PTYs can split one key report across reads. A lone Esc
                    # still needs to reach the editor after a short timeout.
                    partial = PARTIAL_STRING_RE.search(raw) or PARTIAL_CSI_RE.search(raw) or PARTIAL_UTF8_RE.search(raw)
                    if partial:
                        input_tail = partial[0]
                        raw = raw[:partial.start()]
                        # Once CSI parameters start, wait for the final byte
                        # even if the terminal stalls between fragments. Esc
                        # alone, a bare introducer and an unfinished string
                        # get a short wait: each can also be a key by itself
                        # (Esc, Option+[, Option+]).
                        brief = input_tail in (b"\x1b", b"\x1b[", b"\x1bO") or PARTIAL_STRING_RE.fullmatch(input_tail)
                        escape_deadline = time.monotonic() + 0.04 if brief else float("inf")
                if not raw:
                    continue

                for tok in tokenize_input(raw):
                    if pending_submit_at and (
                        not is_terminal_noise(tok) or tok.startswith((b"\x1b[<", b"\x1b[M"))
                    ):
                        # A person can change the draft or leave the composer
                        # while the voice submit waits for startup/idle.
                        pending_submit_at = 0.0
                    # Pass focus/mouse/terminal-query events straight through without breaking line tracking
                    if is_terminal_noise(tok):
                        queue_pty(tok)
                        continue

                    # A bracketed paste is text, so nothing inside it is a
                    # hotkey, Enter or Esc. Dictation owns the prompt while it
                    # records, so a paste made then is dropped like other keys.
                    if tok == b"\x1b[200~":
                        pasting = not state["recording"]
                    if pasting is not None:
                        if pasting:
                            queue_pty(tok)
                            if tok not in (b"\x1b[200~", b"\x1b[201~"):
                                prompt.paste(tok)
                        if tok == b"\x1b[201~":
                            pasting = None
                        continue

                    key = classify_hotkey(tok)
                    if key == "ignore_release":
                        continue
                    if key and key.startswith("release:"):
                        if key[8:] in kept_presses:
                            kept_presses.discard(key[8:])
                        else:
                            queue_pty(tok)
                        continue
                    if key == "ctrl+r":
                        send_engine({"cmd": "tts_replay"})
                        continue

                    if state["recording"]:
                        # While recording: Ctrl+X inserts, Enter submits, Esc/Ctrl+C cancels
                        if key == "ctrl+x":
                            # Not stt_toggle: if the recording has already
                            # ended when this arrives, a toggle would start one.
                            send_engine({"cmd": "stt_stop"})
                        elif key == "enter":
                            send_engine({"cmd": "stt_submit"})
                        elif key in ("esc", "ctrl+c"):
                            send_engine({"cmd": "stt_cancel"})
                        if key in ("enter", "esc", "ctrl+c"):
                            kept_presses.add(key)
                        if key in ("ctrl+x", "enter", "esc", "ctrl+c"):
                            state["end_requested"] = state["end_requested"] or time.monotonic()
                        # Ignore other stray keypresses during dictation
                        continue

                    # Idle hotkeys (always intercepted — matches Pi keybindings where Ctrl+G never opens vim)
                    if key == "ctrl+x":
                        send_engine({"cmd": "stt_toggle"})
                        continue
                    if key == "ctrl+g":
                        send_engine({"cmd": "tts_stop"})
                        continue
                    if key == "ctrl+t":
                        send_engine({"cmd": "toggle_tts"})
                        continue
                    if key == "ctrl+]":
                        send_engine({"cmd": "toggle_converse"})
                        continue
                    if key == "f8":
                        send_engine({"cmd": "tts_replay"})
                        continue

                    if key in ("enter", "esc", "ctrl+c"):
                        kept_presses.discard(key)
                    if key == "enter":
                        queue_pty(tok)
                        # Ctrl+J inserts a newline, so the line tracker loses context.
                        prompt.reset(known=tok != b"\n")
                        continue

                    if key in ("ctrl+c", "esc") or is_ctrl_u(tok):
                        prompt.reset()
                        queue_pty(tok)
                    else:
                        if navigation_key(tok) in ("tab", "up", "down"):
                            prompt.reset(known=False)
                            queue_pty(tok)
                        else:
                            queue_pty(prompt.edit(tok))

    finally:
        try:
            termios.tcsetattr(stdin_fd, termios.TCSADRAIN, orig_termios)
        except Exception:
            pass
        try:
            os.close(master_fd)
        except Exception:
            pass
        if ipc_sock:
            try:
                ipc_sock.sendall(b'{"cmd":"shutdown"}\n')
            except Exception:
                pass
            try:
                ipc_sock.close()
            except Exception:
                pass
        if engine_proc.poll() is None:
            try:
                engine_proc.terminate()
                engine_proc.wait(timeout=1.5)
            except Exception:
                try:
                    engine_proc.kill()
                except Exception:
                    pass
        try:
            if os.path.exists(sock_path):
                os.unlink(sock_path)
            os.rmdir(sock_dir)
        except Exception:
            pass

    sys.exit(exit_code)
