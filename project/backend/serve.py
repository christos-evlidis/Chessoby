import sys
sys.dont_write_bytecode = True

import ctypes
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
import subprocess
from threading import Event, Lock, RLock, Thread
from time import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import chess.pgn
from flask import Flask, jsonify, request, send_from_directory
from flask_sock import Sock

import db
try:
    from live_watcher import LiveBoardWatcher
except Exception:
    LiveBoardWatcher = None

BASE_DIR = Path(__file__).parent
SRC_DIR = BASE_DIR.parent / "src"
IS_WIN = sys.platform == "win32"
_DEFAULT_ENGINE = (
    str(SRC_DIR / "engine/stockfish/stockfish-19/stockfish-windows-x86-64-universal.exe")
    if IS_WIN
    else (shutil.which("stockfish") or "stockfish")
)
ENGINE = Path(os.environ.get("CHESSOBY_ENGINE", _DEFAULT_ENGINE))
THREADS = int(os.environ.get("CHESSOBY_THREADS", "10" if IS_WIN else "1"))
GAME_DEPTH = int(os.environ.get("CHESSOBY_DEPTH", "20" if IS_WIN else "16"))
GAME_MOVETIME = int(os.environ.get("CHESSOBY_MOVETIME", "10000" if IS_WIN else "3000"))
GAME_HASH = int(os.environ.get("CHESSOBY_HASH", "1024" if IS_WIN else "128"))

FEN = re.compile(
    r"[prnbqkPRNBQK1-8]+(?:/[prnbqkPRNBQK1-8]+){7} [wb] (?:-|K?Q?k?q?) (?:-|[a-h][36]) [0-9]{1,6} [1-9][0-9]{0,5}"
)
USERNAME_RE = re.compile(r"^[a-zA-Z0-9_-]{2,40}$")

app = Flask(__name__, static_folder=None)
sock = Sock(app)
db.init_db()
db.cleanup_stale_live_games()


def _pin_live_popup_window():
    """Make the 'Chessoby Live' Chrome popup always-on-top and non-resizable on Windows."""
    import ctypes.wintypes as wt
    import time as _time

    user32 = ctypes.windll.user32
    user32.IsWindowVisible.argtypes = [wt.HWND]
    user32.GetWindowTextLengthW.argtypes = [wt.HWND]
    user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
    user32.GetWindowLongW.argtypes = [wt.HWND, ctypes.c_int]
    user32.GetWindowLongW.restype = ctypes.c_long
    user32.SetWindowLongW.argtypes = [wt.HWND, ctypes.c_int, ctypes.c_long]
    user32.SetWindowPos.argtypes = [
        wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint
    ]

    HWND_TOPMOST = wt.HWND(-1)
    SWP_NOMOVE = 0x0002
    SWP_NOSIZE = 0x0001
    SWP_FRAMECHANGED = 0x0020
    GWL_STYLE = -16
    WS_THICKFRAME = 0x00040000
    WS_MAXIMIZEBOX = 0x00010000

    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

    for _ in range(40):  # retry up to ~8 seconds for the popup to appear
        found_hwnd = []

        def callback(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            if length > 0:
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                if "chessoby live" in buf.value.lower():
                    found_hwnd.append(hwnd)
                    return False
            return True

        user32.EnumWindows(EnumWindowsProc(callback), 0)
        if found_hwnd:
            hwnd = found_hwnd[0]
            style = user32.GetWindowLongW(hwnd, GWL_STYLE)
            style &= ~(WS_THICKFRAME | WS_MAXIMIZEBOX)
            user32.SetWindowLongW(hwnd, GWL_STYLE, style)
            user32.SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                1262,
                948,
                SWP_NOMOVE | SWP_FRAMECHANGED,
            )
            return
        _time.sleep(0.2)


class LiveSessionManager:
    """Manages on-screen live board detection, popup state, background Stockfish, and Chess.com merge."""

    def __init__(self):
        self._lock = RLock()
        self._clients = {}  # username -> set of send_ws callables
        self._watcher = None
        self._active_user = None
        self._watching = False  # True while scanning for a board; turns False once board is found
        self._status = {"state": "stopped", "message": ""}
        self._session = None  # dict with gameId, moves, fens, turn, bestMove, evalText, analyzedCount, logs, active
        self._queue = Queue()
        self._worker_stop = Event()
        self._worker_thread = None

    def subscribe(self, username, send_ws):
        with self._lock:
            self._clients.setdefault(username, set()).add(send_ws)
            is_user = self._active_user == username
            watching = is_user and self._watching
            status = dict(self._status) if is_user else {"state": "stopped", "message": ""}
            session = self._snapshot_session() if is_user and self._session else None
        send_ws({"type": "live_status", "watching": watching, **status})
        if session:
            send_ws({"type": "live_state", "session": session})

    def unsubscribe(self, username, send_ws):
        with self._lock:
            s = self._clients.get(username)
            if s:
                s.discard(send_ws)
                if not s:
                    del self._clients[username]

    def _broadcast(self, username, payload):
        with self._lock:
            targets = list(self._clients.get(username, ()))
        for fn in targets:
            fn(payload)

    def _snapshot_session(self):
        if not self._session:
            return None
        return {
            "gameId": self._session["gameId"],
            "active": self._session["active"],
            "pgn": self._session["pgn"],
            "white": self._session["white"],
            "black": self._session["black"],
            "moves": list(self._session["moves"]),
            "turn": self._session["turn"],
            "bestMove": self._session["bestMove"],
            "evalText": self._session["evalText"],
            "depth": self._session["depth"],
            "analyzedCount": self._session["analyzedCount"],
            "totalPositions": len(self._session["fens"]),
            "analyses": dict(self._session["analyses"]),
            "logs": list(self._session["logs"][-80:]),
        }

    def _add_log(self, username, text):
        ts = datetime.now().strftime("%H:%M:%S")
        with self._lock:
            if self._session is not None:
                self._session["logs"].append(f"[{ts}] {text}")
                snap = self._snapshot_session()
            else:
                snap = None
        if snap:
            self._broadcast(username, {"type": "live_state", "session": snap})

    def start_for(self, username):
        old_watcher = None
        with self._lock:
            if self._watcher is not None:
                old_watcher = self._watcher
                self._watcher = None
            self._active_user = username
            self._watching = True
            self._session = None
            self._status = {"state": "checking", "message": "Checking for live board"}
            self._ensure_worker()
            if LiveBoardWatcher is None:
                self._broadcast(username, {"type": "live_status", "watching": False, "state": "stopped", "message": "Live board watching is only available on Windows."})
                return
            watcher = LiveBoardWatcher(
                username=username,
                on_status=lambda st: self._on_watcher_status(username, st),
                on_game_start=lambda ev: self._on_game_start(username, ev),
                on_move=lambda ev: self._on_move(username, ev),
                on_game_end=lambda ev: self._on_game_end(username, ev),
            )
            self._watcher = watcher
        if old_watcher is not None:
            old_watcher.stop()
        watcher.start()
        self._broadcast(username, {"type": "live_status", "watching": True, **self._status})

    def stop(self, username=None):
        old_watcher = None
        with self._lock:
            if username and self._active_user != username:
                return
            prev_user = self._active_user
            if self._watcher is not None:
                old_watcher = self._watcher
                self._watcher = None
            self._watching = False
            self._status = {"state": "stopped", "message": ""}
        if old_watcher is not None:
            old_watcher.stop()
        if prev_user:
            self._broadcast(prev_user, {"type": "live_status", "watching": False, **self._status})

    def finish_now(self, username):
        """Manually finish the live game from the popup and trigger Chess.com merge."""
        with self._lock:
            if self._active_user != username or not self._session or not self._session["active"]:
                return
            gid = self._session["gameId"]
            moves = list(self._session["moves"])
            fens = list(self._session["fens"])
            self._session["active"] = False
            old_watcher = self._watcher
            self._watcher = None
            self._watching = False
            self._status = {"state": "stopped", "message": ""}
        if old_watcher is not None:
            old_watcher.stop()
        self._broadcast(username, {"type": "live_status", "watching": False, **self._status})
        self._add_log(username, "Game marked finished — finishing Stockfish queue & syncing Chess.com…")
        self._queue.put((username, gid, -1, "", True, moves, fens))

    def _on_watcher_status(self, username, status):
        # Keep sidebar status clean: "Checking for live board" until a game is found
        pass

    def _on_game_start(self, username, ev):
        ts = datetime.now().strftime("%H:%M:%S")
        game = ev.get("game") or {}
        with self._lock:
            self._watching = False
            self._status = {"state": "found", "message": "Live chessboard found"}
            self._session = {
                "gameId": ev["gameId"],
                "active": True,
                "pgn": game.get("pgn") or "",
                "white": game.get("white") or {"username": username, "rating": 0, "result": "*"},
                "black": game.get("black") or {"username": "Opponent", "rating": 0, "result": "*"},
                "moves": [],
                "fens": [ev["fen"]],
                "turn": "White",
                "bestMove": "—",
                "evalText": "—",
                "depth": 0,
                "analyzedCount": 0,
                "analyses": {},
                "logs": [f"[{ts}] Live chessboard found — recording & analyzing"],
            }
            snap = self._snapshot_session()
        db.upsert_user(username)
        self._broadcast(username, {"type": "live_status", "watching": False, **self._status})
        self._broadcast(username, {"type": "live_found", "gameId": ev["gameId"]})
        self._broadcast(username, {"type": "live_state", "session": snap})
        Thread(target=_pin_live_popup_window, daemon=True).start()
        self._queue.put((username, ev["gameId"], 0, ev["fen"], False, None, None))

    def _on_move(self, username, ev):
        san = ev.get("san", "")
        ply = ev["ply"]
        fen = ev["fen"]
        game = ev.get("game") or {}
        ts = datetime.now().strftime("%H:%M:%S")
        with self._lock:
            if not self._session or self._session["gameId"] != ev["gameId"]:
                return
            self._session["moves"].append(san)
            self._session["fens"].append(fen)
            if game.get("pgn"):
                self._session["pgn"] = game["pgn"]
            self._session["turn"] = "Black" if ply % 2 == 1 else "White"
            self._session["bestMove"] = "Analyzing…"
            move_no = (ply + 1) // 2
            side = "White" if ply % 2 == 1 else "Black"
            self._session["logs"].append(f"[{ts}] Move {move_no} ({side}): {san}")
            snap = self._snapshot_session()
        self._broadcast(username, {"type": "live_state", "session": snap})
        self._queue.put((username, ev["gameId"], ply, fen, False, None, None))

    def _on_game_end(self, username, ev):
        with self._lock:
            if not self._session or self._session["gameId"] != ev["gameId"]:
                return
            self._session["active"] = False
            moves = list(self._session["moves"])
            fens = list(self._session["fens"])
            old_watcher = self._watcher
            self._watcher = None
            self._watching = False
            self._status = {"state": "stopped", "message": ""}
        if old_watcher is not None:
            old_watcher.stop()
        self._broadcast(username, {"type": "live_status", "watching": False, **self._status})
        self._add_log(username, "Game ended — waiting for Stockfish & syncing Chess.com…")
        self._queue.put((username, ev["gameId"], -1, "", True, moves, fens))

    def _merge_with_chesscom(self, username, live_game_id, live_moves, live_fens):
        import time as _time

        if not live_moves:
            self._add_log(username, "No moves recorded; skipping Chess.com merge.")
            return

        def broadcast_ws(payload):
            self._broadcast(username, payload)
            return True

        matched = None
        # Chess.com's public API can take 5-20s to publish a just-finished game, so retry a few times
        for attempt in range(3):
            if attempt > 0:
                _time.sleep(8.0)
            self._add_log(username, "Fetching latest games from Chess.com…")
            try:
                sync_user_games(username, True, broadcast_ws)
            except Exception:
                self._add_log(username, "Could not sync from Chess.com right now.")
                continue

            games, _ = db.get_user_games(username)
            for g in games[:15]:
                pgn_text = g.get("pgn") or ""
                try:
                    parsed = chess.pgn.read_game(io.StringIO(pgn_text))
                    if not parsed:
                        continue
                    b = parsed.board()
                    sans = []
                    for m in parsed.mainline_moves():
                        sans.append(b.san(m))
                        b.push(m)
                    if sans == live_moves:
                        matched = g
                        break
                except Exception:
                    continue
            if matched:
                break

        if not matched:
            self._add_log(username, "No exact matching Chess.com game found yet — live analyses stay cached for when it syncs.")
            return

        official_id = db._game_id(matched)
        copied = db.migrate_live_analyses(username, live_game_id, official_id)
        if copied >= len(live_fens):
            db.mark_game_analyzed(username, official_id)
        w = (matched.get("white") or {}).get("username", "?")
        b = (matched.get("black") or {}).get("username", "?")
        self._add_log(username, f"Merged with Chess.com game ({w} vs {b}) — {copied} positions ready!")
        games, analyzed = db.get_user_games(username)
        self._broadcast(username, {
            "type": "games",
            "username": username,
            "games": games,
            "analyzedGameIds": analyzed,
        })

    def _ensure_worker(self):
        if self._worker_thread is not None and self._worker_thread.is_alive():
            return
        self._worker_stop.clear()
        self._worker_thread = Thread(target=self._analysis_worker, daemon=True)
        self._worker_thread.start()

    def _parse_eval_summary(self, combined, fen):
        first = combined.split("||")[0]
        white_turn = fen.split(" ")[1] == "w"
        sign = 1 if white_turn else -1
        best = "—"
        if " pv " in first:
            pv = first.split(" pv ", 1)[1].strip().split()
            if pv:
                best = pv[0]
        ev_text = "—"
        m_mate = re.search(r"\bscore mate (-?\d+)", first)
        m_cp = re.search(r"\bscore cp (-?\d+)", first)
        m_depth = re.search(r"\bdepth (\d+)", first)
        depth = int(m_depth.group(1)) if m_depth else 0
        if m_mate:
            val = int(m_mate.group(1)) * sign
            ev_text = f"{'+' if val > 0 else '-'}M{abs(val)}"
        elif m_cp:
            val = (int(m_cp.group(1)) * sign) / 100.0
            ev_text = f"{val:+.2f}"
        return best, ev_text, depth

    def _analysis_worker(self):
        engine = None
        engine_ready = False

        def ensure_engine():
            nonlocal engine, engine_ready
            if engine_ready and engine is not None and engine.poll() is None:
                return True
            try:
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                engine = subprocess.Popen(
                    [str(ENGINE)],
                    cwd=ENGINE.parent if ENGINE.parent.exists() else None,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    creationflags=flags,
                )
            except OSError:
                return False
            for cmd in (
                "uci",
                f"setoption name Threads value {THREADS}",
                f"setoption name Hash value {GAME_HASH}",
                "setoption name MultiPV value 2",
                "isready",
            ):
                engine.stdin.write(cmd + "\n")
            engine.stdin.flush()
            for line in engine.stdout:
                if line.strip() == "readyok":
                    engine_ready = True
                    return True
            return False

        try:
            while not self._worker_stop.is_set():
                try:
                    username, game_id, ply, fen, is_done_marker, live_moves, live_fens = self._queue.get(timeout=1.0)
                except Empty:
                    continue
                if is_done_marker:
                    self._merge_with_chesscom(username, game_id, live_moves or [], live_fens or [])
                    continue

                key = f"{GAME_DEPTH}m2|{fen}"
                cached = db.load_user_analysis_by_keys(username, [key])
                if key in cached:
                    combined = cached[key]
                    db.save_position_analysis(username, game_id, key, combined)
                else:
                    if not ensure_engine():
                        continue
                    try:
                        engine.stdin.write(f"position fen {fen}\n")
                        engine.stdin.write(f"go depth {GAME_DEPTH} movetime {GAME_MOVETIME}\n")
                        engine.stdin.flush()
                        last1 = None
                        last2 = None
                        last_stream_d = 0
                        for line in engine.stdout:
                            line = line.strip()
                            if line.startswith("info ") and " score " in line and " pv " in line and "bound" not in line:
                                if " multipv 2 " in line:
                                    last2 = line
                                else:
                                    last1 = line
                                    # Stream intermediate best move to popup so it responds in <200ms
                                    b_tmp, e_tmp, d_tmp = self._parse_eval_summary(last1, fen)
                                    if d_tmp >= 10 and d_tmp >= last_stream_d + 2:
                                        last_stream_d = d_tmp
                                        with self._lock:
                                            if self._session and self._session["gameId"] == game_id and ply == len(self._session["fens"]) - 1:
                                                self._session["bestMove"] = b_tmp
                                                self._session["evalText"] = e_tmp
                                                self._session["depth"] = d_tmp
                                                snap_tmp = self._snapshot_session()
                                            else:
                                                snap_tmp = None
                                        if snap_tmp:
                                            self._broadcast(username, {"type": "live_state", "session": snap_tmp})
                            elif line.startswith("bestmove"):
                                break
                        if last1 is None:
                            last1 = "info depth 0 score cp 0 pv (none)"
                        combined = f"{last1}||{last2}" if last2 else last1
                        db.save_position_analysis(username, game_id, key, combined)
                    except OSError:
                        engine_ready = False
                        continue

                best, ev_text, depth = self._parse_eval_summary(combined, fen)
                ts = datetime.now().strftime("%H:%M:%S")
                with self._lock:
                    if self._session and self._session["gameId"] == game_id:
                        self._session["analyzedCount"] += 1
                        self._session["analyses"][fen] = combined
                        if ply == len(self._session["fens"]) - 1:
                            self._session["bestMove"] = best
                            self._session["evalText"] = ev_text
                            self._session["depth"] = depth
                        self._session["logs"].append(
                            f"[{ts}] Analyzed ply {ply}: {ev_text} · best {best} (D{depth})"
                        )
                        snap = self._snapshot_session()
                    else:
                        snap = None
                if snap:
                    self._broadcast(username, {"type": "live_state", "session": snap})
        finally:
            if engine is not None and engine.poll() is None:
                try:
                    engine.kill()
                except OSError:
                    pass


live_manager = LiveSessionManager()


@app.after_request
def add_headers(response):
    response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    response.headers["Cross-Origin-Embedder-Policy"] = "require-corp"
    response.headers.setdefault("Cache-Control", "no-cache")
    return response


@app.route("/")
@app.route("/u/<username>")
@app.route("/live/<username>")
def index(username=None):
    prefix = request.headers.get("X-Script-Name", "").rstrip("/")
    if not prefix:
        return send_from_directory(SRC_DIR / "html", "index.html")
    html = (SRC_DIR / "html" / "index.html").read_text(encoding="utf-8")
    html = html.replace('href="/', f'href="{prefix}/').replace('src="/', f'src="{prefix}/')
    return html, 200, {"Content-Type": "text/html; charset=utf-8"}


@app.route("/api/users")
def api_users():
    return jsonify({"users": db.list_users()})


@app.route("/sounds/default/<clip>")
def sound_clip(clip):
    if not re.fullmatch(r"(move-self|move-opponent|capture|castle|promote|move-check)\.mp3", clip):
        return ("", 404)
    path = SRC_DIR / "sounds" / "default" / clip
    if not path.is_file():
        return ("", 204)
    return send_from_directory(SRC_DIR / "sounds" / "default", clip)


@app.route("/<path:filename>")
def static_files(filename):
    return send_from_directory(SRC_DIR, filename)


def fetch_json(url, timeout=15):
    req = Request(url, headers={"User-Agent": "Chessoby local chess analysis"})
    with urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read())


def sync_user_games(username, force, send_ws):
    now = datetime.now(timezone.utc)
    current_month = now.strftime("%Y/%m")
    prev_month = datetime.fromtimestamp(
        now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp() - 1,
        timezone.utc,
    ).strftime("%Y/%m")

    # If we already have games in DB and this isn't a forced refresh, send them immediately
    existing_games, existing_analyzed = db.get_user_games(username)
    if existing_games and not force:
        send_ws({
            "type": "games",
            "username": username,
            "games": existing_games,
            "analyzedGameIds": existing_analyzed,
        })

    try:
        archives_data = fetch_json(f"https://api.chess.com/pub/player/{username}/games/archives")
        archives = archives_data.get("archives")
        if not isinstance(archives, list):
            raise ValueError("Invalid archives response")
    except HTTPError as e:
        if e.code == 404:
            send_ws({"type": "error", "message": f"Chess.com user '{username}' not found."})
            return
        if not existing_games:
            send_ws({"type": "error", "message": "Could not reach Chess.com API."})
        else:
            send_ws({"type": "sync_done"})
        return
    except (URLError, OSError, ValueError):
        if not existing_games:
            send_ws({"type": "error", "message": "Could not reach Chess.com API."})
        else:
            send_ws({"type": "sync_done"})
        return

    synced = db.get_synced_archives(username)
    now_ts = time()
    to_fetch = []
    for archive_url in reversed(archives):
        parts = archive_url.rstrip("/").split("/")
        if len(parts) < 2:
            continue
        month = f"{parts[-2]}/{parts[-1]}"
        fetched_at = synced.get(month)
        if fetched_at is None:
            to_fetch.append((month, archive_url))
        elif force and month in (current_month, prev_month):
            to_fetch.append((month, archive_url))
        elif month in (current_month, prev_month) and (now_ts - fetched_at) >= 25:
            to_fetch.append((month, archive_url))

    total = len(to_fetch)
    if total:
        send_ws({"type": "sync_progress", "done": 0, "total": total, "month": to_fetch[0][0]})

    for idx, (month, archive_url) in enumerate(to_fetch, start=1):
        try:
            data = fetch_json(archive_url)
            games = data.get("games")
            if isinstance(games, list):
                db.upsert_games(username, games)
                db.mark_archive_synced(username, month)
        except (HTTPError, URLError, OSError, ValueError):
            pass
        send_ws({"type": "sync_progress", "done": idx, "total": total, "month": month})

    db.upsert_user(username)
    all_games, analyzed_ids = db.get_user_games(username)
    if not all_games:
        send_ws({"type": "error", "message": f"No standard games found for '{username}'."})
        return
    send_ws({
        "type": "games",
        "username": username,
        "games": all_games,
        "analyzedGameIds": analyzed_ids,
    })


@sock.route("/ws/<username>")
def ws_user(ws, username):
    username = (username or "").strip().lower()
    if not USERNAME_RE.fullmatch(username):
        ws.send(json.dumps({"type": "error", "message": "Invalid username."}))
        return

    send_lock = Lock()
    job_lock = Lock()
    closed = Event()
    current_job = {"cancel": None, "proc": None}

    def send_ws(payload):
        if closed.is_set():
            return False
        try:
            with send_lock:
                ws.send(json.dumps(payload))
            return True
        except Exception:
            closed.set()
            return False

    def cancel_job():
        with job_lock:
            if current_job["cancel"] is not None:
                current_job["cancel"].set()
            proc = current_job["proc"]
            if proc is not None and proc.poll() is None:
                try:
                    proc.kill()
                except OSError:
                    pass
            current_job["cancel"] = None
            current_job["proc"] = None

    def start_engine_proc(below_normal=False):
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if below_normal:
            flags |= getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
        return subprocess.Popen(
            [str(ENGINE)],
            cwd=ENGINE.parent if ENGINE.parent.exists() else None,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            creationflags=flags,
        )

    def run_game_analysis(game_id, fens, cancel_ev):
        cache = db.load_game_analysis(username, game_id)
        # Also reuse any positions already analyzed during a live session
        all_keys = [f"{GAME_DEPTH}m2|{f}" for f in fens]
        missing_keys = [k for k in all_keys if k not in cache]
        if missing_keys:
            reused = db.load_user_analysis_by_keys(username, missing_keys)
            for k, v in reused.items():
                cache[k] = v
                db.save_position_analysis(username, game_id, k, v)
        engine = None
        engine_ready = False

        def ensure_engine():
            nonlocal engine, engine_ready
            if engine_ready:
                return True
            try:
                engine = start_engine_proc(below_normal=True)
            except OSError:
                send_ws({"type": "error", "message": "Native Stockfish could not start."})
                return False
            with job_lock:
                if cancel_ev.is_set() or closed.is_set():
                    engine.kill()
                    return False
                current_job["proc"] = engine
            for cmd in (
                "uci",
                f"setoption name Threads value {THREADS}",
                f"setoption name Hash value {GAME_HASH}",
                "setoption name MultiPV value 2",
                "isready",
            ):
                engine.stdin.write(cmd + "\n")
            engine.stdin.flush()
            for line in engine.stdout:
                if cancel_ev.is_set() or closed.is_set():
                    return False
                if line.strip() == "readyok":
                    engine_ready = True
                    return True
            return False

        try:
            for index, fen in enumerate(fens):
                if cancel_ev.is_set() or closed.is_set():
                    return
                key = f"{GAME_DEPTH}m2|{fen}"
                if key in cache:
                    if not send_ws({
                        "type": "game_analysis",
                        "gameId": game_id,
                        "index": index,
                        "line": cache[key],
                    }):
                        return
                    continue

                if not ensure_engine():
                    return
                engine.stdin.write(f"position fen {fen}\n")
                engine.stdin.write(f"go depth {GAME_DEPTH} movetime {GAME_MOVETIME}\n")
                engine.stdin.flush()
                last1 = None
                last2 = None
                for line in engine.stdout:
                    if cancel_ev.is_set() or closed.is_set():
                        return
                    line = line.strip()
                    if line.startswith("info ") and " score " in line and " pv " in line and "bound" not in line:
                        if " multipv 2 " in line:
                            last2 = line
                        else:
                            last1 = line
                    elif line.startswith("bestmove"):
                        break
                if cancel_ev.is_set() or closed.is_set():
                    return
                if last1 is None:
                    last1 = "info depth 0 score cp 0 pv (none)"
                combined = f"{last1}||{last2}" if last2 else last1
                db.save_position_analysis(username, game_id, key, combined)
                if not send_ws({
                    "type": "game_analysis",
                    "gameId": game_id,
                    "index": index,
                    "line": combined,
                }):
                    return

            if not cancel_ev.is_set() and not closed.is_set():
                db.mark_game_analyzed(username, game_id)
                send_ws({"type": "game_analysis_done", "gameId": game_id})
        except OSError:
            pass
        finally:
            if engine is not None:
                if engine.poll() is None:
                    try:
                        engine.kill()
                    except OSError:
                        pass
                try:
                    engine.wait()
                except OSError:
                    pass

    def run_branch_analysis(fen, depth, cancel_ev):
        engine = None
        try:
            engine = start_engine_proc(below_normal=False)
        except OSError:
            send_ws({"type": "error", "message": "Native Stockfish could not start."})
            return
        with job_lock:
            if cancel_ev.is_set() or closed.is_set():
                engine.kill()
                return
            current_job["proc"] = engine
        try:
            commands = [
                "uci",
                f"setoption name Threads value {THREADS}",
                "setoption name Hash value 256",
                "setoption name MultiPV value 2",
                "isready",
                f"position fen {fen}",
                f"go depth {depth}" if depth else "go infinite",
            ]
            engine.stdin.write("\n".join(commands) + "\n")
            engine.stdin.flush()
            for line in engine.stdout:
                if cancel_ev.is_set() or closed.is_set():
                    return
                line = line.strip()
                if not send_ws({"type": "branch_analysis", "fen": fen, "line": line}):
                    return
                if line.startswith("bestmove"):
                    break
            if not cancel_ev.is_set() and not closed.is_set():
                send_ws({"type": "branch_analysis_done", "fen": fen})
        except OSError:
            pass
        finally:
            if engine.poll() is None:
                try:
                    engine.kill()
                except OSError:
                    pass
            try:
                engine.wait()
            except OSError:
                pass

    sync_lock = Lock()

    def run_sync(force):
        if not sync_lock.acquire(blocking=False):
            return
        try:
            sync_user_games(username, force, send_ws)
        finally:
            sync_lock.release()

    live_manager.subscribe(username, send_ws)

    try:
        while True:
            raw = ws.receive()
            if raw is None:
                break
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            msg_type = msg.get("type")

            if msg_type == "sync":
                force = bool(msg.get("force", False))
                Thread(target=run_sync, args=(force,), daemon=True).start()

            elif msg_type == "live_toggle":
                if msg.get("enabled"):
                    live_manager.start_for(username)
                else:
                    live_manager.stop(username)

            elif msg_type == "live_finish":
                live_manager.finish_now(username)

            elif msg_type == "analyze_game":
                fens = msg.get("fens")
                game_id = str(msg.get("gameId") or "default")
                if (
                    not isinstance(fens, list)
                    or len(fens) > 1000
                    or not all(isinstance(f, str) and len(f) <= 120 and FEN.fullmatch(f) for f in fens)
                ):
                    send_ws({"type": "error", "message": "Invalid FEN list."})
                    continue
                cancel_job()
                cancel_ev = Event()
                with job_lock:
                    current_job["cancel"] = cancel_ev
                Thread(target=run_game_analysis, args=(game_id, fens, cancel_ev), daemon=True).start()

            elif msg_type == "analyze_branch":
                fen = str(msg.get("fen") or "")
                try:
                    depth = max(1, min(30, int(msg.get("depth", 20))))
                except (ValueError, TypeError):
                    depth = 20
                if len(fen) > 120 or not FEN.fullmatch(fen):
                    send_ws({"type": "error", "message": "Invalid FEN."})
                    continue
                cancel_job()
                cancel_ev = Event()
                with job_lock:
                    current_job["cancel"] = cancel_ev
                Thread(target=run_branch_analysis, args=(fen, depth, cancel_ev), daemon=True).start()

            elif msg_type == "stop_analysis":
                cancel_job()
    finally:
        closed.set()
        live_manager.unsubscribe(username, send_ws)
        cancel_job()


if __name__ == "__main__":
    print("Chessoby (Flask + WebSocket): http://127.0.0.1:4173", flush=True)
    app.run(host="127.0.0.1", port=4173, threaded=True)
