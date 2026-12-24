"""Live on-screen chessboard detector and move tracker.

Uses PIL.ImageGrab + numpy + python-chess (no heavy ML dependencies) to:
1. Locate an 8x8 chessboard on screen (works with any chess.com theme).
2. Detect board orientation (white at bottom vs black at bottom).
3. Track legal moves by diffing the 64 squares against the previous board state.
4. Emit callbacks for game start, each move, and game end.
"""

from __future__ import annotations

import ctypes
import io
from threading import Event, Thread, current_thread
import time
from typing import Callable, Optional

import chess
import chess.pgn
import numpy as np
from PIL import ImageGrab


class _RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


def _foreground_window_info() -> tuple[str, Optional[tuple[int, int, int, int]]]:
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return "", None
        length = user32.GetWindowTextLengthW(hwnd)
        title = ""
        if length > 0:
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            title = buf.value
        rect = _RECT()
        if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            # Clamp to non-negative screen coords and ensure valid area
            l, t, r, b = rect.left, rect.top, rect.right, rect.bottom
            if r - l > 200 and b - t > 200:
                return title, (l, t, r, b)
        return title, None
    except Exception:
        return "", None


def _is_left_mouse_down() -> bool:
    try:
        return bool(ctypes.windll.user32.GetAsyncKeyState(0x01) & 0x8000)
    except Exception:
        return False


def _grab_screen_rgb(bbox: Optional[tuple[int, int, int, int]] = None) -> Optional[np.ndarray]:
    try:
        img = ImageGrab.grab(bbox=bbox, all_screens=True)
        return np.asarray(img.convert("RGB"), dtype=np.uint8)
    except Exception:
        return None


def _find_board_bbox(rgb: np.ndarray) -> Optional[tuple[int, int, int, int]]:
    """Find the (x1, y1, x2, y2) bounding box of an 8x8 chessboard on screen.

    Strategy:
    - Downsample to ~1/2 resolution for speed.
    - Compute horizontal and vertical gradient magnitudes.
    - Look for 7 equally-spaced strong internal grid lines (period `sq` between
      35px and 160px at full resolution, i.e. board size 280px..1280px).
    - Verify the candidate 8x8 grid has a strong alternating checkerboard pattern
      (light squares vs dark squares have consistent color separation).
    """
    h, w, _ = rgb.shape
    scale = 2
    small = rgb[::scale, ::scale]
    sh, sw, _ = small.shape
    gray = (
        0.299 * small[:, :, 0]
        + 0.587 * small[:, :, 1]
        + 0.114 * small[:, :, 2]
    ).astype(np.float32)

    # Edge strength along x (vertical lines) and y (horizontal lines)
    gx = (np.abs(np.diff(gray, axis=1)) > 5.0)
    gy = (np.abs(np.diff(gray, axis=0)) > 5.0)

    # Smooth projections slightly (+/-1px) so fractional square sizes (e.g. 55.5px) still align
    kernel = np.array([0.5, 1.0, 0.5], dtype=np.float32)
    col_proj = np.convolve(gx.sum(axis=0).astype(np.float32), kernel, mode="same")

    # Search for a strong periodic comb of 7 internal lines with spacing `sq`
    min_sq = max(18, int(min(sh, sw) * 0.035))
    max_sq = min(sh // 8, sw // 8)
    if max_sq <= min_sq:
        return None

    # Coarse scan over square sizes (0.5px steps): find best x0, then compute row_proj inside [x0:x0+board_sz]
    best_checker = 0.0
    best_cand = None

    for sq2 in range(min_sq * 2, max_sq * 2 + 1, 1):
        sq = sq2 * 0.5
        board_sz = int(round(sq * 8))
        if board_sz > sh or board_sz > sw:
            break

        max_x0 = sw - board_sz - 1
        max_y0 = sh - board_sz - 1
        if max_x0 <= 0 or max_y0 <= 0:
            continue

        x_scores = np.zeros(max_x0, dtype=np.float32)
        for k in range(0, 9):
            off = int(round(k * sq))
            w_k = 0.6 if k in (0, 8) else 1.0
            x_scores += w_k * col_proj[off : off + max_x0]

        x0 = int(np.argmax(x_scores))

        # Project horizontal edges only within the candidate board's x-range
        row_proj = np.convolve(
            gy[:, x0 : x0 + board_sz].sum(axis=1).astype(np.float32),
            kernel,
            mode="same",
        )
        y_scores = np.zeros(max_y0, dtype=np.float32)
        for k in range(0, 9):
            off = int(round(k * sq))
            w_k = 0.6 if k in (0, 8) else 1.0
            y_scores += w_k * row_proj[off : off + max_y0]

        y0_peak = int(np.argmax(y_scores))
        # Check y0_peak and +/- 1 square shifts in case a browser toolbar aligned with the top edge
        best_y0 = y0_peak
        best_y_ch = -1.0
        sq_int = int(round(sq))
        for cand_y0 in (y0_peak - sq_int, y0_peak, y0_peak + sq_int):
            if 0 <= cand_y0 and cand_y0 + board_sz <= sh:
                ch = _checkerboard_score(small[cand_y0 : cand_y0 + board_sz, x0 : x0 + board_sz])
                if ch > best_y_ch:
                    best_y_ch = ch
                    best_y0 = cand_y0
        if best_y_ch > best_checker:
            best_checker = best_y_ch
            best_cand = (x0, best_y0, board_sz)

    if best_cand is None or best_checker < 8.0:
        return None

    # Refine around best_cand at 1px step in downsampled space
    bx0, by0, bsz = best_cand
    best_box = (bx0 * scale, by0 * scale, (bx0 + bsz) * scale, (by0 + bsz) * scale)

    for dsz in range(-4, 5):
        board_sz = bsz + dsz
        if board_sz < min_sq * 8 or board_sz > min(sh, sw):
            continue
        for dx in range(-3, 4):
            x0 = bx0 + dx
            if x0 < 0 or x0 + board_sz > sw:
                continue
            for dy in range(-3, 4):
                y0 = by0 + dy
                if y0 < 0 or y0 + board_sz > sh:
                    continue
                checker = _checkerboard_score(small[y0 : y0 + board_sz, x0 : x0 + board_sz])
                if checker > best_checker:
                    best_checker = checker
                    best_box = (x0 * scale, y0 * scale, (x0 + board_sz) * scale, (y0 + board_sz) * scale)

    if best_checker < 12.0:
        return None
    return best_box


def _checkerboard_score(crop: np.ndarray) -> float:
    """Measure how strongly an 8x8 crop looks like a chessboard.

    Samples the corner margins of each of the 64 squares (where pieces don't
    cover the background) and checks that (r+c)%2==0 squares are consistently
    one color and (r+c)%2==1 squares are consistently another color.
    """
    h, w, _ = crop.shape
    sq_h = h / 8.0
    sq_w = w / 8.0
    even_vals = []
    odd_vals = []

    for r in range(8):
        y1 = int(r * sq_h + sq_h * 0.06)
        y2 = max(y1 + 1, int(r * sq_h + sq_h * 0.18))
        for c in range(8):
            x1 = int(c * sq_w + sq_w * 0.78)
            x2 = max(x1 + 1, int(c * sq_w + sq_w * 0.92))
            patch = crop[y1:y2, x1:x2]
            if patch.size == 0:
                continue
            mean_rgb = patch.mean(axis=(0, 1))
            if (r + c) % 2 == 0:
                even_vals.append(mean_rgb)
            else:
                odd_vals.append(mean_rgb)

    if len(even_vals) < 16 or len(odd_vals) < 16:
        return 0.0

    even_arr = np.array(even_vals)
    odd_arr = np.array(odd_vals)
    even_med = np.median(even_arr, axis=0)
    odd_med = np.median(odd_arr, axis=0)

    # Color separation between light and dark squares
    sep = float(np.linalg.norm(even_med - odd_med))
    # Consistency within each parity (lower spread = cleaner board; mean penalizes off-board rows)
    spread = float(
        np.mean(np.linalg.norm(even_arr - even_med, axis=1))
        + np.mean(np.linalg.norm(odd_arr - odd_med, axis=1))
    )
    if sep < 15.0:
        return 0.0
    return sep - 1.5 * spread


def _extract_squares(board_rgb: np.ndarray) -> np.ndarray:
    """Extract 64 inner-square patches as shape (8, 8, 24, 24, 3) float32."""
    h, w, _ = board_rgb.shape
    sq_h = h / 8.0
    sq_w = w / 8.0
    out = np.empty((8, 8, 24, 24, 3), dtype=np.float32)
    for r in range(8):
        y1 = int((r + 0.14) * sq_h)
        y2 = int((r + 0.86) * sq_h)
        ys = np.linspace(y1, max(y1, y2 - 1), 24).astype(int)
        for c in range(8):
            x1 = int((c + 0.14) * sq_w)
            x2 = int((c + 0.86) * sq_w)
            xs = np.linspace(x1, max(x1, x2 - 1), 24).astype(int)
            out[r, c] = board_rgb[np.ix_(ys, xs)]
    return out


def _square_occupancy(squares: np.ndarray) -> np.ndarray:
    """Estimate whether each (r, c) square has a piece (high internal variance)."""
    # Empty squares are nearly uniform color; occupied squares have edges/contrast
    std = squares.std(axis=(2, 3)).mean(axis=2)  # shape (8, 8)
    return std


def _is_starting_position(squares: np.ndarray) -> Optional[bool]:
    """Check if the board looks like the standard chess starting position.

    Returns:
      True  if White is at the bottom (ranks 1-2 at rows 6-7)
      False if Black is at the bottom (ranks 1-2 at rows 0-1)
      None  if not the starting position
    """
    occ = _square_occupancy(squares)
    top2 = occ[0:2, :]
    mid4 = occ[2:6, :]
    bot2 = occ[6:8, :]

    # Starting position: EVERY square in top 2 and bottom 2 rows has a piece,
    # and EVERY square in the middle 4 rows is empty (no piece moved yet).
    if float(top2.min()) < 8.0 or float(bot2.min()) < 8.0:
        return None
    if float(mid4.max()) > 10.0:
        return None

    # Determine orientation: compare brightness of piece centers in top2 vs bot2
    # White pieces are brighter than black pieces on any standard theme
    top_lum = float(squares[0:2, :, 6:18, 6:18, :].mean())
    bot_lum = float(squares[6:8, :, 6:18, 6:18, :].mean())
    white_at_bottom = bot_lum >= top_lum
    return white_at_bottom


def _rc_to_square(r: int, c: int, white_at_bottom: bool) -> chess.Square:
    if white_at_bottom:
        file_idx = c
        rank_idx = 7 - r
    else:
        file_idx = 7 - c
        rank_idx = r
    return chess.square(file_idx, rank_idx)


def _square_to_rc(sq: chess.Square, white_at_bottom: bool) -> tuple[int, int]:
    file_idx = chess.square_file(sq)
    rank_idx = chess.square_rank(sq)
    if white_at_bottom:
        return 7 - rank_idx, file_idx
    return rank_idx, 7 - file_idx


def _affected_squares(board: chess.Board, move: chess.Move) -> set[chess.Square]:
    sqs = {move.from_square, move.to_square}
    if board.is_castling(move):
        rank = chess.square_rank(move.from_square)
        if chess.square_file(move.to_square) == 6:  # kingside
            sqs.add(chess.square(7, rank))
            sqs.add(chess.square(5, rank))
        else:  # queenside
            sqs.add(chess.square(0, rank))
            sqs.add(chess.square(3, rank))
    elif board.is_en_passant(move):
        cap_rank = chess.square_rank(move.from_square)
        cap_file = chess.square_file(move.to_square)
        sqs.add(chess.square(cap_file, cap_rank))
    return sqs


def _occupancy_mismatch(board: chess.Board, sq_c_occ: dict[chess.Square, float]) -> int:
    """Count how many of the 64 squares disagree between `board` and visual occupancy."""
    mismatches = 0
    for sq in chess.SQUARES:
        has_piece = board.piece_at(sq) is not None
        vis_occ = sq_c_occ[sq] > 11.0
        if has_piece != vis_occ:
            mismatches += 1
    return mismatches


def _match_legal_move(
    board: chess.Board,
    prev_sq: np.ndarray,
    curr_sq: np.ndarray,
    white_at_bottom: bool,
) -> list[chess.Move]:
    """Match the visual diff between prev_sq and curr_sq to 1 (or 2 fast) legal moves.

    Verifies full 64-square occupancy agreement so fast back-to-back moves or
    mid-animation frames can never be misread as a different legal move.
    """
    diff = np.abs(curr_sq - prev_sq).mean(axis=(2, 3, 4))  # shape (8, 8)
    if float(diff.max()) < 14.0:
        return []

    prev_occ = _square_occupancy(prev_sq)
    curr_occ = _square_occupancy(curr_sq)

    sq_diff = {}
    sq_p_occ = {}
    sq_c_occ = {}
    for r in range(8):
        for c in range(8):
            sq = _rc_to_square(r, c, white_at_bottom)
            sq_diff[sq] = float(diff[r, c])
            sq_p_occ[sq] = float(prev_occ[r, c])
            sq_c_occ[sq] = float(curr_occ[r, c])

    # 1. Try all 1-ply legal moves, requiring strong 64-square occupancy match
    best_move = None
    best_mismatches = 99
    best_score = -1e9

    for move in board.legal_moves:
        if move.promotion and move.promotion != chess.QUEEN:
            continue
        aff = _affected_squares(board, move)
        if min(sq_diff[s] for s in aff) < 12.0:
            continue
        from_drop = sq_p_occ[move.from_square] - sq_c_occ[move.from_square]
        if from_drop < 8.0 or sq_c_occ[move.from_square] > 16.0:
            continue
        if sq_c_occ[move.to_square] < 14.0:
            continue

        board.push(move)
        mm = _occupancy_mismatch(board, sq_c_occ)
        board.pop()

        in_mean = sum(sq_diff[s] for s in aff) / len(aff)
        score = in_mean + from_drop * 1.2
        if mm < best_mismatches or (mm == best_mismatches and score > best_score):
            best_mismatches = mm
            best_score = score
            best_move = move

    # Accept 1-ply move only if at most 2 squares disagree (e.g., an arrow on 2 empty squares)
    if best_move is not None and best_mismatches <= 2 and best_score >= 30.0:
        return [best_move]

    # 2. Fallback: if 2 fast moves happened in one frame (e.g. premove / instant reply),
    # check 2-ply sequences whose final 64-square occupancy matches cleanly.
    best_pair: list[chess.Move] = []
    best_pair_mm = 99
    for m1 in board.legal_moves:
        if m1.promotion and m1.promotion != chess.QUEEN:
            continue
        # m1's from_square must have changed
        if sq_diff[m1.from_square] < 12.0:
            continue
        board.push(m1)
        for m2 in board.legal_moves:
            if m2.promotion and m2.promotion != chess.QUEEN:
                continue
            if sq_diff[m2.from_square] < 12.0 or sq_diff[m2.to_square] < 12.0:
                continue
            board.push(m2)
            mm = _occupancy_mismatch(board, sq_c_occ)
            board.pop()
            if mm < best_pair_mm:
                best_pair_mm = mm
                best_pair = [m1, m2]
                if mm == 0:
                    board.pop()
                    return best_pair
        board.pop()

    if best_pair and best_pair_mm <= 1:
        return best_pair
    return []


def board_to_pgn(board: chess.Board, white_name: str, black_name: str) -> str:
    game = chess.pgn.Game()
    game.headers["Event"] = "Live Game (Screen)"
    game.headers["Site"] = "Chess.com"
    game.headers["White"] = white_name
    game.headers["Black"] = black_name
    game.headers["Result"] = board.result() if board.is_game_over() else "*"
    node = game
    for move in board.move_stack:
        node = node.add_variation(move)
    exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
    return game.accept(exporter)


class LiveBoardWatcher:
    """Background thread that watches the screen for a live chess.com game."""

    def __init__(
        self,
        username: str,
        on_status: Callable[[dict], None],
        on_game_start: Callable[[dict], None],
        on_move: Callable[[dict], None],
        on_game_end: Callable[[dict], None],
        poll_interval: float = 0.15,
    ):
        self.username = username
        self.on_status = on_status
        self.on_game_start = on_game_start
        self.on_move = on_move
        self.on_game_end = on_game_end
        self.poll_interval = poll_interval

        self._stop = Event()
        self._thread: Optional[Thread] = None
        self._bbox: Optional[tuple[int, int, int, int]] = None
        self._board: Optional[chess.Board] = None
        self._white_at_bottom: bool = True
        self._ref_squares: Optional[np.ndarray] = None
        self._game_id: Optional[str] = None
        self._start_time: int = 0
        self._last_board_seen: float = 0.0
        self._pending_move: Optional[chess.Move] = None
        self._pending_count: int = 0
        self._last_status: str = ""

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def start(self) -> None:
        if self.running:
            return
        self._stop.clear()
        self._thread = Thread(target=self._loop, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None and self._thread is not current_thread():
            self._thread.join(timeout=2.0)
        self._thread = None
        self._emit_status("stopped", "Live watcher stopped")

    def reset_game(self) -> None:
        if self._game_id and self._board is not None:
            self._finish_current_game()
        self._bbox = None
        self._board = None
        self._ref_squares = None
        self._pending_move = None
        self._pending_count = 0

    def _emit_status(self, state: str, message: str) -> None:
        key = f"{state}:{message}"
        if key != self._last_status:
            self._last_status = key
            self.on_status({"state": state, "message": message})

    def _white_black_names(self) -> tuple[str, str]:
        if self._white_at_bottom:
            return self.username, "Opponent"
        return "Opponent", self.username

    def _build_game_obj(self, live: bool) -> dict:
        w_name, b_name = self._white_black_names()
        res_w = "*"
        res_b = "*"
        if self._board and self._board.is_game_over():
            res = self._board.result()
            if res == "1-0":
                res_w, res_b = "win", "checkmated"
            elif res == "0-1":
                res_w, res_b = "checkmated", "win"
            else:
                res_w, res_b = "agreed", "agreed"
        pgn = board_to_pgn(self._board, w_name, b_name) if self._board else ""
        return {
            "uuid": self._game_id,
            "url": f"live://{self._game_id}",
            "pgn": pgn,
            "time_class": "live",
            "time_control": "live",
            "end_time": int(time.time()),
            "rules": "chess",
            "live": live,
            "white": {"username": w_name, "rating": 0, "result": res_w},
            "black": {"username": b_name, "rating": 0, "result": res_b},
        }

    def _start_new_game(self, squares: np.ndarray, white_at_bottom: bool) -> None:
        if self._game_id and self._board is not None and len(self._board.move_stack) > 0:
            self._finish_current_game()
        self._board = chess.Board()
        self._white_at_bottom = white_at_bottom
        self._ref_squares = squares.copy()
        self._start_time = int(time.time())
        self._game_id = f"live_{self._start_time}"
        self._pending_move = None
        self._pending_count = 0
        self._emit_status("live", "Live game detected")
        self.on_game_start({
            "gameId": self._game_id,
            "game": self._build_game_obj(live=True),
            "fen": self._board.fen(en_passant="legal"),
            "ply": 0,
        })

    def _finish_current_game(self) -> None:
        if not self._game_id or self._board is None:
            return
        game_obj = self._build_game_obj(live=False)
        gid = self._game_id
        self._game_id = None
        self._board = None
        self._ref_squares = None
        self.on_game_end({"gameId": gid, "game": game_obj})
        self._emit_status("watching", "Scanning screen for chessboard…")

    def _loop(self) -> None:
        self._emit_status("watching", "Scanning screen for chessboard…")
        last_search = 0.0

        while not self._stop.is_set():
            t0 = time.monotonic()
            # Only scan inside the foreground Chess.com browser window
            raw_title, win_rect = _foreground_window_info()
            title = raw_title.lower()
            is_chesscom = (
                "chessoby" not in title
                and (
                    "chess.com" in title
                    or "play chess" in title
                    or "chess:" in title
                    or "chess analysis" in title
                )
            )
            if not is_chesscom or win_rect is None:
                self._stop.wait(self.poll_interval)
                continue

            rgb = _grab_screen_rgb(bbox=win_rect)
            if rgb is None:
                self._stop.wait(1.0)
                continue

            now = time.monotonic()
            # Re-detect board bounding box if we don't have one yet
            if self._bbox is None:
                if now - last_search >= 1.2:
                    last_search = now
                    bbox = _find_board_bbox(rgb)
                    if bbox is not None:
                        self._bbox = bbox
                        self._last_board_seen = now
                        self._emit_status("board_found", "Board detected — waiting for game start")
            else:
                x1, y1, x2, y2 = self._bbox
                h, w, _ = rgb.shape
                if x2 <= w and y2 <= h:
                    crop = rgb[y1:y2, x1:x2]
                    if _checkerboard_score(crop[::2, ::2]) < 10.0:
                        # Board moved or covered
                        if now - self._last_board_seen > 15.0:
                            if self._game_id and self._board and len(self._board.move_stack) > 0:
                                self._finish_current_game()
                            self._bbox = None
                            self._emit_status("watching", "Scanning screen for chessboard…")
                    else:
                        self._last_board_seen = now
                        squares = _extract_squares(crop)
                        start_orient = _is_starting_position(squares)

                        if start_orient is not None:
                            # Starting position on screen!
                            if self._board is None or len(self._board.move_stack) >= 2:
                                self._start_new_game(squares, start_orient)
                            elif self._board is not None and len(self._board.move_stack) == 0:
                                # Keep refreshing reference while still at move 0
                                self._ref_squares = squares.copy()
                                self._white_at_bottom = start_orient
                        elif self._board is not None and self._ref_squares is not None:
                            # Never match a move while the user is dragging a piece (left mouse held down)
                            if _is_left_mouse_down():
                                self._pending_move = None
                                self._pending_count = 0
                                continue
                            moves = _match_legal_move(
                                self._board,
                                self._ref_squares,
                                squares,
                                self._white_at_bottom,
                            )
                            if moves:
                                move_key = tuple(moves)
                                if move_key == self._pending_move:
                                    self._pending_count += 1
                                else:
                                    self._pending_move = move_key
                                    self._pending_count = 1

                                # Confirm after 2 consecutive frames (~0.3s) so animations settle
                                if self._pending_count >= 2:
                                    self._ref_squares = squares.copy()
                                    self._pending_move = None
                                    self._pending_count = 0
                                    for mv in moves:
                                        if mv not in self._board.legal_moves:
                                            break
                                        san = self._board.san(mv)
                                        self._board.push(mv)
                                        ply = len(self._board.move_stack)
                                        is_over = self._board.is_game_over()
                                        self.on_move({
                                            "gameId": self._game_id,
                                            "game": self._build_game_obj(live=not is_over),
                                            "fen": self._board.fen(en_passant="legal"),
                                            "ply": ply,
                                            "san": san,
                                        })
                                        if is_over:
                                            self._finish_current_game()
                                            break
                            else:
                                self._pending_move = None
                                self._pending_count = 0
                else:
                    self._bbox = None

            elapsed = time.monotonic() - t0
            wait_s = max(0.05, self.poll_interval - elapsed)
            self._stop.wait(wait_s)
