import json
import os
import sqlite3
from pathlib import Path
from threading import Lock
from time import time

DB_PATH = Path(os.environ.get("DATA_DIR", str(Path(__file__).parent / "database"))) / "chessoby.db"
DB_LOCK = Lock()


def _connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db():
    with DB_LOCK, _connect() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                username TEXT PRIMARY KEY,
                created_at REAL NOT NULL,
                last_synced_at REAL
            );

            CREATE TABLE IF NOT EXISTS archives (
                username TEXT NOT NULL,
                archive TEXT NOT NULL,
                fetched_at REAL NOT NULL,
                PRIMARY KEY (username, archive)
            );

            CREATE TABLE IF NOT EXISTS games (
                username TEXT NOT NULL,
                game_id TEXT NOT NULL,
                end_time INTEGER NOT NULL,
                time_class TEXT,
                time_control TEXT,
                white_username TEXT,
                white_rating INTEGER,
                white_result TEXT,
                black_username TEXT,
                black_rating INTEGER,
                black_result TEXT,
                url TEXT,
                pgn TEXT NOT NULL,
                raw_json TEXT NOT NULL,
                analyzed INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (username, game_id)
            );

            CREATE INDEX IF NOT EXISTS idx_games_user_time
                ON games (username, end_time DESC);

            CREATE TABLE IF NOT EXISTS analyses (
                username TEXT NOT NULL,
                game_id TEXT NOT NULL,
                cache_key TEXT NOT NULL,
                info_line TEXT NOT NULL,
                PRIMARY KEY (username, game_id, cache_key)
            );
            """
        )


def upsert_user(username):
    now = time()
    with DB_LOCK, _connect() as conn:
        conn.execute(
            """
            INSERT INTO users (username, created_at, last_synced_at)
            VALUES (?, ?, ?)
            ON CONFLICT(username) DO UPDATE SET last_synced_at = excluded.last_synced_at
            """,
            (username, now, now),
        )


def list_users():
    with DB_LOCK, _connect() as conn:
        rows = conn.execute(
            """
            SELECT u.username, u.last_synced_at, COUNT(g.game_id) AS game_count
            FROM users u
            LEFT JOIN games g ON g.username = u.username
            GROUP BY u.username
            ORDER BY COALESCE(u.last_synced_at, u.created_at) DESC
            LIMIT 20
            """
        ).fetchall()
        return [dict(r) for r in rows]


def get_synced_archives(username):
    with DB_LOCK, _connect() as conn:
        rows = conn.execute(
            "SELECT archive, fetched_at FROM archives WHERE username = ?",
            (username,),
        ).fetchall()
        return {r["archive"]: r["fetched_at"] for r in rows}


def mark_archive_synced(username, archive):
    with DB_LOCK, _connect() as conn:
        conn.execute(
            """
            INSERT INTO archives (username, archive, fetched_at)
            VALUES (?, ?, ?)
            ON CONFLICT(username, archive) DO UPDATE SET fetched_at = excluded.fetched_at
            """,
            (username, archive, time()),
        )


def _game_id(game):
    return str(game.get("uuid") or game.get("url") or game.get("pgn") or "")


def upsert_games(username, games_list):
    rows = []
    for g in games_list:
        if not g.get("pgn"):
            continue
        if g.get("rules") and g.get("rules") != "chess":
            continue
        gid = _game_id(g)
        if not gid:
            continue
        w = g.get("white") or {}
        b = g.get("black") or {}
        rows.append(
            (
                username,
                gid,
                int(g.get("end_time") or 0),
                g.get("time_class") or "",
                g.get("time_control") or "",
                w.get("username") or "",
                w.get("rating"),
                w.get("result") or "",
                b.get("username") or "",
                b.get("rating"),
                b.get("result") or "",
                g.get("url") or "",
                g["pgn"],
                json.dumps(g, separators=(",", ":")),
            )
        )
    if not rows:
        return 0
    with DB_LOCK, _connect() as conn:
        conn.executemany(
            """
            INSERT INTO games (
                username, game_id, end_time, time_class, time_control,
                white_username, white_rating, white_result,
                black_username, black_rating, black_result,
                url, pgn, raw_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(username, game_id) DO UPDATE SET
                end_time = excluded.end_time,
                time_class = excluded.time_class,
                time_control = excluded.time_control,
                white_username = excluded.white_username,
                white_rating = excluded.white_rating,
                white_result = excluded.white_result,
                black_username = excluded.black_username,
                black_rating = excluded.black_rating,
                black_result = excluded.black_result,
                url = excluded.url,
                pgn = excluded.pgn,
                raw_json = excluded.raw_json
            """,
            rows,
        )
    return len(rows)


def get_user_games(username):
    with DB_LOCK, _connect() as conn:
        rows = conn.execute(
            "SELECT raw_json, game_id, analyzed FROM games WHERE username = ? ORDER BY end_time DESC",
            (username,),
        ).fetchall()
    games = []
    analyzed_ids = []
    for r in rows:
        games.append(json.loads(r["raw_json"]))
        if r["analyzed"]:
            analyzed_ids.append(r["game_id"])
    return games, analyzed_ids


def mark_game_analyzed(username, game_id):
    with DB_LOCK, _connect() as conn:
        conn.execute(
            "UPDATE games SET analyzed = 1 WHERE username = ? AND game_id = ?",
            (username, game_id),
        )


def load_game_analysis(username, game_id):
    with DB_LOCK, _connect() as conn:
        rows = conn.execute(
            "SELECT cache_key, info_line FROM analyses WHERE username = ? AND game_id = ?",
            (username, game_id),
        ).fetchall()
    return {r["cache_key"]: r["info_line"] for r in rows}


def load_user_analysis_by_keys(username, cache_keys):
    """Look up cached position analyses for this user across all games (including live games)."""
    if not cache_keys:
        return {}
    out = {}
    with DB_LOCK, _connect() as conn:
        # Query in chunks to stay well under SQLite variable limit
        for i in range(0, len(cache_keys), 200):
            chunk = cache_keys[i : i + 200]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT cache_key, info_line FROM analyses WHERE username = ? AND cache_key IN ({placeholders})",
                [username, *chunk],
            ).fetchall()
            for r in rows:
                out[r["cache_key"]] = r["info_line"]
    return out


def cleanup_stale_live_games():
    """Remove any legacy live_* rows from the games table."""
    with DB_LOCK, _connect() as conn:
        conn.execute("DELETE FROM games WHERE game_id LIKE 'live_%'")


def migrate_live_analyses(username, live_game_id, target_game_id):
    """Copy analyzed positions from a live session to the official Chess.com game_id."""
    with DB_LOCK, _connect() as conn:
        rows = conn.execute(
            "SELECT cache_key, info_line FROM analyses WHERE username = ? AND game_id = ?",
            (username, live_game_id),
        ).fetchall()
        if rows:
            conn.executemany(
                """
                INSERT INTO analyses (username, game_id, cache_key, info_line)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(username, game_id, cache_key) DO UPDATE SET info_line = excluded.info_line
                """,
                [(username, target_game_id, r["cache_key"], r["info_line"]) for r in rows],
            )
        conn.execute(
            "DELETE FROM analyses WHERE username = ? AND game_id = ?",
            (username, live_game_id),
        )
        return len(rows)


def save_position_analysis(username, game_id, cache_key, info_line):
    with DB_LOCK, _connect() as conn:
        conn.execute(
            """
            INSERT INTO analyses (username, game_id, cache_key, info_line)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(username, game_id, cache_key) DO UPDATE SET info_line = excluded.info_line
            """,
            (username, game_id, cache_key, info_line),
        )
