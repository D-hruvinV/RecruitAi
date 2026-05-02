# RecruitAI — AI-Powered Recruitment Platform

A unified recruitment hub built with **FastAPI + Next.js**. It ingests candidate data from **resume uploads (PDF / DOCX)**, **Gmail**, **HRMS (BambooHR / mock)**, and **LinkedIn “Save as PDF”** exports; structures it with **Gemini 2.0 Flash**; deduplicates candidates with a **3-layer cascading scorer**; and powers **natural-language search**, **AI job-to-candidate matching**, **referrals**, **shortlists**, **analytics**, and **real-time updates over WebSockets** — all behind **JWT + Google OAuth**.

> **Reference deployment:** [breach-26.vercel.app](https://breach-26.vercel.app)

> Looking for the deep dive (full architecture, flows, DB schema, API reference, deployment internals)? See **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## Table of contents

1. [Features](#features)
2. [Tech stack](#tech-stack)
3. [High-level architecture](#high-level-architecture)
4. [Getting started (local)](#getting-started-local)
5. [Environment variables](#environment-variables)
6. [Deployment (quick reference)](#deployment-quick-reference)
7. [Project layout](#project-layout)

---

## Features

**Multi-source ingestion** — Single + batch resume upload (PDF / DOCX, ≤ 10 MB, up to 20 per batch), LinkedIn “Save as PDF” parser, Gmail OAuth sync, BambooHR HRMS sync (real or mock). Failed parses with no usable name are silently skipped — no `Unknown` stubs.

**Intelligent deduplication** — A 4-key blocker (email, normalized phone, name prefix, pgvector ANN) feeds a 3-layer cascading scorer (deterministic → null-safe weighted across 5 signals → semantic + fuzzy bypass). Thresholds: `AUTO_MERGE ≥ 0.85`, `MANUAL_REVIEW ≥ 0.60`. Field-level merger with placeholder detection, array unions, and a JSONB audit trail.

**Natural-language search** — Groq Llama 3 8B parses queries into structured intent (with regex/seniority/city-alias fallbacks), then runs strict SQL pre-filters + pgvector cosine ranking, falling back to a 4-signal SQL composite scorer when embeddings are missing.

**AI job matching** — Auto-embedded job openings, two-pass match (pgvector + non-semantic fallback), composite of `0.50·sem + 0.25·skill + 0.15·exp + 0.10·title` (semantic weight redistributed when no embedding), with a 20 % minimum-relevance threshold and a side-by-side compare view.

**Platform** — JWT (HS256) + Google OAuth 2.0 (login, signup, *and* account linking), singleton FastAPI **WebSocket** manager for live ingestion / dedup / sync events, parallel analytics queries (`asyncio.gather`), and a Next.js client with **30 s SWR-style cache + prefetch-on-hover**.

---

## Tech stack

| Layer | Technology |
|-------|------------|
| Backend | Python 3.11, FastAPI, SQLAlchemy 2 (async), Pydantic v2 |
| Orchestration | LangChain + **LangGraph** (compiled state graph for ingestion) |
| LLMs | **Gemini 2.0 Flash** (parsing), **Gemini Embeddings 768d**, **Groq Llama 3 8B** (search intent) |
| Database | PostgreSQL + **pgvector** (Supabase pooler in transaction mode) |
| Frontend | Next.js 16 (App Router), React 19, TypeScript 5, Tailwind 4 |
| UI | shadcn / Base UI, Recharts, Framer Motion, Lucide |
| Auth | JWT (PyJWT, HS256, 24 h) + Google OAuth 2.0 |
| Realtime | Native FastAPI WebSockets (singleton `ConnectionManager`) |
| Hosting | Render (API), Vercel (web), Supabase (DB) |

---

## High-level architecture

```
┌──────────────────────────────┐         ┌──────────────────────────────┐
│   Next.js 16 (App Router)    │ ◄─────► │      FastAPI + LangGraph     │
│   SWR cache · prefetch · WS  │  REST   │   parsing · dedup · search   │
└──────────────────────────────┘   WS    │   jobs · realtime · auth     │
                                         └──────────────┬───────────────┘
                                                        │ asyncpg (SSL)
                                                        ▼
                                         ┌──────────────────────────────┐
                                         │  PostgreSQL + pgvector       │
                                         │  candidates · jobs · queue …│
                                         └──────────────────────────────┘
```

For the full diagram, end-to-end flows (ingestion graph, dedup pipeline, hybrid search, job matching, realtime), DB schema, API reference, frontend pages, WebSocket events, and the deployment process flow, see **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## Getting started (local)

### Prerequisites
- **Python 3.11+** and **Node.js 18+**
- A PostgreSQL database with the **`vector`** extension (Supabase recommended)
- API keys: **Gemini** (Google AI Studio), **Groq**; **Google OAuth client** if you use Google login or Gmail sync

### 1. Backend

```bash
cd backend
python -m venv venv
# Windows: venv\Scripts\activate
# macOS/Linux: source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env       # fill in values (see below)
```

### 2. Frontend

```bash
cd frontend
npm install
```

`frontend/.env.local`:

```env
NEXT_PUBLIC_API_URL=http://localhost:8000
```

> The WebSocket URL is derived from `NEXT_PUBLIC_API_URL` automatically (`http` → `ws`).

### 3. Database

In your Postgres SQL editor (once per database):

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

Tables are created on first backend start via SQLAlchemy `create_all`. Alembic migrations are also provided under `backend/alembic/versions/`.

### 4. Run

```bash
# Terminal 1 — API
cd backend && uvicorn backend.main:app --reload --port 8000

# Terminal 2 — Web UI
cd frontend && npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### 5. (Optional) Sample data

```bash
python -m backend.scripts.seed
```

Credentials are defined as `SEED_USER_EMAIL` / `SEED_USER_PASSWORD` in `backend/scripts/seed.py`.

---

## Environment variables

### Backend (`backend/.env`)

```env
DATABASE_URL=postgresql://USER:PASS@HOST:6543/DBNAME    # Supabase pooler URL recommended

JWT_SECRET=change-me-min-32-chars
JWT_ALGORITHM=HS256
ACCESS_TOKEN_EXPIRE_MINUTES=1440        # 24 h

GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=http://localhost:3000/login/callback

GEMINI_API_KEY=...
GEMINI_MODEL=gemini-2.0-flash
GROQ_API_KEY=...

BAMBOOHR_API_KEY=
BAMBOOHR_SUBDOMAIN=
MOCK_HRMS_ENABLED=True

GMAIL_CREDENTIALS_JSON=
MOCK_GMAIL_ENABLED=True
```

### Frontend (`frontend/.env.local`)

```env
NEXT_PUBLIC_API_URL=http://localhost:8000
```

For production, set `NEXT_PUBLIC_API_URL` to your public API origin (e.g. the Render URL).

---

## Deployment (quick reference)

- **Backend (Render)** — Build: `pip install -r backend/requirements.txt`. Start: `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`. Pin `PYTHON_VERSION=3.11.x`. Set `DATABASE_URL`, `JWT_SECRET`, AI keys, Google OAuth secrets.
- **Frontend (Vercel)** — Framework Next.js, **Root Directory `frontend`**, env `NEXT_PUBLIC_API_URL=https://<render-app>.onrender.com`.
- **Database (Supabase)** — Enable pgvector, use the **transaction pooler** URL on port `6543`.
- **Google OAuth** — Add `http://localhost:3000/login/callback` and `https://<vercel-app>/login/callback` as redirect URIs; enable **Gmail API** if you use Gmail sync.

Full deployment internals (pooler config, release flow, OAuth steps) live in **[ARCHITECTURE.md](./ARCHITECTURE.md#deployment-process)**.

---

## Project layout

```
breach-26-main/
├── backend/                 # FastAPI app, services, models, alembic
│   ├── main.py
│   ├── api/                 # auth, ingest, candidates, search, jobs, dedup, …
│   ├── core/                # config, database, auth, oauth, websocket_manager
│   ├── services/            # workflows, parsing, dedup, search, jobs, email, hrms
│   ├── models/              # SQLAlchemy ORM
│   └── schemas/             # Pydantic
│
├── frontend/                # Next.js 16 App Router
│   ├── app/                 # routes (~18 pages)
│   ├── components/          # layout + UI
│   ├── providers/           # auth + websocket
│   └── lib/                 # api client (cache + prefetch), types, utils
│
├── ARCHITECTURE.md          # deep dive
└── README.md                # this file
```

---

## License

Built for a hackathon. All rights reserved.
