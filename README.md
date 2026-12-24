<div align="center">

# Chessoby

**A private, local Stockfish chess analysis platform for Chess.com games with live on-screen board detection and persistent SQLite evaluation caching.**

[![Web App](https://img.shields.io/badge/Client-Vanilla_SPA_%2B_PWA-4285F4?logo=googlechrome&logoColor=white)](#architecture-overview)
[![JavaScript](https://img.shields.io/badge/JavaScript-ES6%2B-F7DF1E?logo=javascript&logoColor=black)](#project-structure)
[![Python](https://img.shields.io/badge/Backend-Flask_%2B_WebSockets-3776AB?logo=python&logoColor=white)](#backend-api--database-design)
[![Engine](https://img.shields.io/badge/Engine-Native_Stockfish_19-0F9D58)](#analysis--caching-model)

</div>

---

## Overview

**Chessoby** is a full-stack local chess analysis web application pairing a responsive single-page frontend with a Python/Flask REST and WebSocket backend powered by a native multi-threaded **Stockfish** UCI engine.

Designed for **instant, private, and reusable game review**, Chessoby syncs game archives from the Chess.com public API into a local SQLite database, streams MultiPV depth-20 engine evaluations over WebSockets, and caches every evaluated position so re-opening any game or transposition is instantaneous. It also includes an on-screen **Live Board Watcher** that detects active Chess.com games on Windows, streams real-time best-move evaluations to a pinned popup window, and automatically merges live analyses with the official Chess.com game once it finishes.

---

## Key Features

- **Chess.com Archive Sync & Local Persistence:** Incrementally fetches monthly game archives from the Chess.com Public API and stores full PGNs, player ratings, and metadata in a local WAL-mode SQLite database.
- **Native Multi-Threaded Stockfish Analysis:** Runs native Stockfish (`MultiPV=2`, depth 20, 1024 MB hash) in background worker processes and streams evaluations position-by-position over `/ws/<username>` with cancellation support.
- **Live On-Screen Board Detection & Pinned Popup:** Uses `LiveBoardWatcher` to detect active on-screen chessboards, record moves in real time, stream intermediate Stockfish evaluations (`<200ms` updates), and pin the `Chessoby Live` window always-on-top on Windows.
- **Automatic Post-Game Chess.com Merge:** Matches finished live sessions against newly published Chess.com games by move sequence and migrates all cached live evaluations onto the official game ID.
- **Move Classification, Opening Book & Audio Feedback:** Classifies moves (Brilliant, Great, Best, Excellent, Good, Book, Inaccuracy, Mistake, Miss, Blunder, Forced) with custom piece sets, rating badges, an opening book (`book.json`), and move sound effects.

---

## Architecture Overview

The system separates the interactive board/review SPA from the local Flask/WebSocket server, Stockfish UCI workers, and live screen watcher:

```mermaid
flowchart LR
    subgraph Client ["Browser Client (SPA / PWA)"]
        UI["Board & Review UI<br/>(PGN Replay, Eval Bar & Ratings)"]
        LiveUI["Live Analysis Popup<br/>(Always-on-Top Window)"]
    end

    subgraph Server ["Local Backend (Python / Flask / Sock)"]
        API["REST & Static Server<br/>(/api/users, SPA Routes)"]
        WS["WebSocket Hub<br/>(/ws/<username>)"]
        Watcher["LiveBoardWatcher<br/>(Screen Capture & Move Detection)"]
        Engine["Native Stockfish UCI<br/>(MultiPV=2 Worker Pool)"]
        DB[("SQLite3 (WAL)<br/>(Users, Games & Eval Cache)")]
    end

    UI <-->|"Sync, Analysis & Live Events"| WS
    LiveUI <-->|"Real-Time Best Move Stream"| WS
    UI -->|"User List & Static Assets"| API
    WS <-->|"UCI Commands & Eval Lines"| Engine
    WS <-->|"Start / Stop & Move Callbacks"| Watcher
    WS <-->|"Persist Games & Cached FENs"| DB
    API <-->|"Query Recent Users"| DB
```

### Engineering Highlights

- **Cross-Game Position Cache Reuse:** Every evaluated FEN is keyed by `<depth>m2|<fen>` in SQLite (`analyses`). Both full-game reviews and live sessions query and reuse cached evaluations across all of a user's games.
- **Cross-Origin Isolated Headers (`COOP` / `COEP`):** Serves responses with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers for modern browser performance primitives.
- **Cancellable Engine Workers:** Switching games or closing a WebSocket immediately signals an `Event` and terminates the active Stockfish subprocess so CPU resources are never wasted on stale jobs.

---

## Analysis & Caching Model

| Layer | Implementation | Purpose |
| :--- | :--- | :--- |
| **Game Sync** | Chess.com Public API (`/pub/player/<user>/games/archives`) | Incrementally fetches new and recent monthly archives |
| **Engine Execution** | Native Stockfish UCI subprocess (`Threads=10`, `Hash=1024`, `MultiPV=2`) | Deep local evaluation up to depth 20 (`10s` cap per position) |
| **Position Cache** | SQLite `analyses` table keyed by `(username, game_id, cache_key)` | Instant replay and cross-game transposition reuse |
| **Live Analysis** | `LiveBoardWatcher` + `LiveSessionManager` queue | Real-time move tracking, streaming evals, and post-game merge |
| **Database Mode** | SQLite `PRAGMA journal_mode=WAL` + `Lock` | Safe concurrent reads/writes across WebSocket and worker threads |

---

## Backend API & Database Design

### HTTP Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Serves the Chessoby SPA (`project/src/html/index.html`). |
| `GET` | `/u/<username>` | Serves the SPA pre-routed to a specific Chess.com user's games. |
| `GET` | `/live/<username>` | Serves the always-on-top live analysis popup view for a user. |
| `GET` | `/api/users` | Lists up to 20 recently synced users with game counts (`200`). |
| `GET` | `/sounds/default/<clip>` | Serves validated move sound effects (`move-self`, `capture`, `castle`, etc.). |

### WebSocket Protocol (`/ws/<username>`)

- **Archive & Game Sync:** `games`, `sync_progress`, `sync_done`, `error`
- **Stockfish Game Review:** `game_analysis`, `game_analysis_done`
- **Live Board Watcher:** `live_status`, `live_found`, `live_state`

### Database Schema (SQLite via `sqlite3`)

- **`users`**: `username (PK)`, `created_at (REAL)`, `last_synced_at (REAL)`
- **`archives`**: `username (PK)`, `archive (PK)`, `fetched_at (REAL)`
- **`games`**: `username (PK)`, `game_id (PK)`, `end_time (INTEGER, INDEX)`, `time_class (TEXT)`, `time_control (TEXT)`, `white_username (TEXT)`, `white_rating (INTEGER)`, `white_result (TEXT)`, `black_username (TEXT)`, `black_rating (INTEGER)`, `black_result (TEXT)`, `url (TEXT)`, `pgn (TEXT)`, `raw_json (TEXT)`, `analyzed (INTEGER)`
- **`analyses`**: `username (PK)`, `game_id (PK)`, `cache_key (PK)`, `info_line (TEXT)`

---

## Project Structure

```text
Chessoby/
├── .gitignore                                              # Ignored build artifacts, virtualenvs, and local databases
├── README.md                                               # Project documentation and architectural reference
└── project/                                                # Core application workspace
    ├── backend/                                            # Python Flask REST & WebSocket analysis backend
    │   ├── db.py                                           # WAL-mode SQLite schema, game storage, and eval cache
    │   ├── live_watcher.py                                 # On-screen live chessboard detector and move tracker
    │   └── serve.py                                        # Flask app, Chess.com sync, Stockfish workers, and /ws hub
    └── src/                                                # Client web application (SPA / PWA)
        ├── html/                                           # Application markup
        │   └── index.html                                  # Main SPA shell and live popup container
        ├── css/                                            # Application stylesheets
        │   └── styles.css                                  # Board, evaluation bar, move list, and layout styles
        ├── js/                                             # Client-side application logic
        │   └── app.js                                      # Board rendering, PGN replay, WebSocket client, and move ratings
        ├── data/                                           # Static chess datasets
        │   └── book.json                                   # Opening book lookup table
        ├── engine/                                         # Local chess engine binaries
        │   └── stockfish/                                  # Stockfish UCI engine directory
        ├── icons/                                          # Visual assets
        │   ├── pieces/neo-angle/                           # Chess piece sprite set (white & black)
        │   └── ratings/                                    # Move classification badges (brilliant, best, blunder, etc.)
        ├── manifest/                                       # PWA metadata
        │   └── manifest.json                               # Standalone web app manifest
        └── sounds/                                         # Audio feedback clips
            └── default/                                    # Move, capture, castle, check, and promotion MP3s
```
