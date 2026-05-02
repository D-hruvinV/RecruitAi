# Architecture

Deep-dive companion to the [README](./README.md). Covers the full system architecture, end-to-end flows, database schema, API reference, frontend routes, WebSocket events, and the deployment process flow.

---

## Table of contents

1. [System architecture](#system-architecture)
2. [End-to-end flows](#end-to-end-flows)
   - [1. Ingestion (LangGraph state machine)](#1-ingestion-langgraph-state-machine)
   - [2. Deduplication](#2-deduplication)
   - [3. Natural-language search](#3-natural-language-search)
   - [4. Job-to-candidate matching](#4-job-to-candidate-matching)
   - [5. Real-time](#5-real-time)
3. [Database schema](#database-schema)
4. [API reference](#api-reference)
5. [Frontend pages](#frontend-pages)
6. [WebSocket events](#websocket-events)
7. [Deployment process](#deployment-process)
8. [Project structure](#project-structure)

---

## System architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│                       Frontend — Next.js 16                          │
│   pages: /dashboard /candidates /search /upload /jobs /compare       │
│          /dedup /shortlists /referrals /analytics /activity          │
│                                                                      │
│   lib/api.ts: SWR-style 30s cache · in-flight dedup · prefetch       │
│   providers/auth-provider · websocket-provider                       │
└─────────────────────────┬────────────────────────────────────────────┘
                          │ HTTPS REST + WebSocket
┌─────────────────────────▼────────────────────────────────────────────┐
│                       Backend — FastAPI                              │
│  /api/auth · /api/ingest · /api/candidates · /api/search             │
│  /api/jobs · /api/dedup · /api/shortlists · /api/referrals           │
│  /api/employees · /api/analytics · /api/activity · /health · /ws     │
│                                                                      │
│  services/                                                           │
│   ├── workflows/ingestion_graph.py   (LangGraph state machine)       │
│   ├── parsing/   extractor · gemini_parser · embedding               │
│   ├── dedup/     blocker · scorer · engine · merger                  │
│   ├── search/    query_analyzer (Groq) · semantic_search             │
│   ├── jobs/      job_matching_engine                                 │
│   └── candidates/similarity                                          │
│                                                                      │
│  core/  config · database (asyncpg + NullPool) · auth · oauth        │
│         websocket_manager (singleton)                                │
└─────────────────────────┬────────────────────────────────────────────┘
                          │ asyncpg over SSL
┌─────────────────────────▼────────────────────────────────────────────┐
│             PostgreSQL 15+ (Supabase) + pgvector                     │
│   users · candidates · candidate_merge_history · dedup_queue         │
│   jobs · shortlists · shortlist_candidates · employees · referrals   │
│   activity_log                                                       │
│   Vector cols (768d): candidates.embedding · jobs.embedding          │
└──────────────────────────────────────────────────────────────────────┘
```

---

## End-to-end flows

### 1. Ingestion (LangGraph state machine)

```
file_bytes ─► extract_text ─► parse_with_gemini ─► generate_embedding
                  │                  │                    │
                  ▼ (on error)       ▼ (on error)         ▼ (on error)
                              skip / save_as_needs_review

         ─► run_dedup_check ─► save_to_db
                                  │
              AUTO_MERGE ◄────────┼────────► NEW_CANDIDATE
                                  ▼
                          MANUAL_REVIEW (creates DedupQueue row)
```

- **Async nodes:** `run_dedup_check` and `save_to_db` (DB I/O); extraction/parsing/embedding are sync.
- **Fail-fast routing:** any node failure routes directly to `save_to_db`. Parses with no usable `full_name` are **not persisted**.
- Every terminal status broadcasts an `INGESTION_COMPLETE` WebSocket event.
- Ingestion entry points: `POST /api/ingest/upload`, `POST /api/ingest/upload/batch`.
- Parser: Gemini 2.0 Flash with **Groq Llama 3 70B fallback** on rate-limit / timeout (`backend/services/parsing/gemini_parser.py`).

### 2. Deduplication

```
1. Blocker  — email | phone | name(last3+initial) | pgvector(top 10, cos≥0.80)
              → ≤ 20 candidate pool

2. Scorer   — per candidate, 3 layers:
    Layer 1  exact email or phone     → 1.0
    Layer 2  adaptive weighted        → composite(0–1) with null-safe redistribution
             base weights: email .30 · name .25 · embedding .20 · phone .15 · linkedin .10
             single-signal cap 0.40   (one signal alone never auto-merges)
    Layer 3  embedding ≥ 0.82 AND fuzzy name ≥ 0.75 → min(0.7·emb + 0.3·name, 0.90)

3. Classify — best score (with completeness tie-break):
    ≥ 0.85   AUTO_MERGE   → merger.merge_candidates() + history row
    ≥ 0.60   MANUAL_REVIEW → DedupQueue(status=pending)
    < 0.60   NEW_CANDIDATE
```

> **Note:** the `linkedin` weight in the scorer refers to the **LinkedIn URL field on a candidate** (still parsed out of resumes when present). It is a comparison signal, not an integration.

The merger preserves placeholder-aware scalar conflict resolution, **unions** array fields (skills / education / experience), keeps the higher confidence score, and writes everything to `CandidateMergeHistory.field_resolutions` (JSONB).

A retroactive **`POST /api/dedup/scan`** re-checks every active candidate against every other (skipping pairs already in the queue) and broadcasts `SCAN_MATCH_FOUND` / `SCAN_COMPLETE` events.

### 3. Natural-language search

```
NL query
   │
   ▼
Query Analyzer (Groq Llama3 → SearchIntent)  — regex/aliases/seniority fallback
   │
   ▼
Strict SQL pre-filter (NEVER relaxed)
   ├── years_experience ≥ min  AND  < max
   ├── location ILIKE %loc%
   ├── each skill ∈ skills_jsonb ∪ summary ∪ raw_text ∪ current_title
   └── ingestion_status ∈ valid AND ≠ merged
   │
   ▼
Ranking
   ├── If candidates.embedding present → pgvector cosine_distance(order by)
   └── Else → SQL composite (skills 40 / title 25 / experience 20 / summary 15)
```

`SearchIntent` (Pydantic) has: `semantic_query`, `skills`, `location`, `min_experience_years`, `max_experience_years`, `is_strict_skill_match`. City aliases (`nyc → New York`, `sf → San Francisco`, …) and seniority inference (`senior → 5y`, `staff → 8y`, `principal → 12y`) are applied before regex extraction.

### 4. Job-to-candidate matching

```
Job (auto-embed: title + description + skills + location)
   │
   ▼
Pass 1 — pgvector cosine over candidates with embeddings (top 200)
Pass 2 — fallback over remaining (≤ 500) using skill/exp/title only
   │
   ▼
Composite score
  with embedding:    0.50·sem + 0.25·skill + 0.15·exp + 0.10·title
  without embedding: 0.45·skill + 0.30·exp + 0.15·title + 0.10·0.3
   │
   ▼
Filter ≥ 0.20 → sort desc → top_k
```

### 5. Real-time

`GET /ws/{jwt}` accepts a JWT in the URL path. The singleton `ConnectionManager` keeps a `user_id → list[WebSocket]` map and supports both **personal** and **broadcast** sends. The frontend `websocket-provider.tsx` shows toasts and auto-reconnects after 3 s.

---

## Database schema

```
users ─────────┬──► candidates           (created_by)
               ├──► jobs                  (created_by)
               ├──► shortlists            (created_by)
               ├──► activity_log          (user_id)
               └──► dedup_queue           (resolved_by)

candidates ────┬──► dedup_queue           (candidate_a_id, candidate_b_id)
               ├──► candidate_merge_history (primary_id, merged_id)
               ├──► shortlist_candidates  (candidate_id)
               └──► referrals             (candidate_id)

jobs       ────┬──► referrals             (job_id)
employees  ────┘──► referrals             (employee_id)
```

| Table | Notable columns |
|-------|------------------|
| `users` | email, hashed_password, auth_provider, google_access_token / refresh_token / token_expiry, avatar_url |
| `candidates` | full_name, email, phone, linkedin_url, location, current_title, years_experience, skills/education/experience JSONB, summary, raw_text, **embedding (Vector 768)**, source, ingestion_status, confidence_score |
| `candidate_merge_history` | primary_candidate_id, merged_candidate_id, merge_type (`auto`/`manual`), merge_reason, **field_resolutions JSONB** |
| `dedup_queue` | candidate_a_id, candidate_b_id, composite_score, score_breakdown JSONB, status (`pending`/`merged`/`dismissed`) |
| `jobs` | title, company, department, employment_type, experience_required, salary_min/max, skills_required JSONB, **embedding (Vector 768)**, status |
| `shortlists`, `shortlist_candidates` | name, description, junction with `notes` |
| `employees`, `referrals` | employee, candidate, job, status |
| `activity_log` | user_id, action, entity_type, entity_id, metadata JSONB, created_at |

Vector indexes are created on `candidates.embedding` and `jobs.embedding` for cosine search.

> The `candidates.google_access_token` / `google_refresh_token` columns and the legacy `POST /api/auth/google` endpoint are kept for **Google sign-in**. They're populated only with `openid email profile` scopes — no Gmail / Drive / Calendar permissions are ever requested.

---

## API reference

### Auth (`/api/auth`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/register` | Register email/password user → JWT |
| POST | `/login` | Email/password login → JWT |
| GET  | `/google/url` | Get Google OAuth consent URL (login scopes only) |
| POST | `/google/callback` | Exchange code → tokens (login, signup, or **link** to existing JWT) |
| POST | `/google` *(legacy)* | Verify a Google access token → JWT |
| GET  | `/me` | Current user profile |

### Ingestion (`/api/ingest`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/upload` | Single resume from device (PDF / DOCX, ≤ 10 MB) |
| POST | `/upload/batch` | Up to 20 files, processed concurrently |

### Candidates (`/api/candidates`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/?status=active\|merged\|all` | List candidates |
| GET | `/merge-history` | All auto-merge events with field resolutions |
| GET / DELETE | `/cleanup/unknowns` | Bulk delete failed-parse stubs |
| GET / PUT / DELETE | `/{id}` | Profile CRUD |
| GET | `/{id}/similar` | pgvector cosine similar candidates |

### Search (`/api/search`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/` | NL query → parsed intent + ranked results |

### Jobs (`/api/jobs`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST / GET | `/` | Create / list jobs |
| GET | `/{id}` | Job detail |
| POST | `/{id}/match` | AI candidate matching (`top_k` body) |
| POST | `/{id}/compare` | Compare specific candidate IDs |

### Dedup (`/api/dedup`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/queue?status_filter=pending\|merged\|dismissed` | List pairs |
| GET | `/queue/{id}` | Pair detail with both candidates |
| POST | `/queue/{id}/merge` | Approve merge (supports `field_overrides`) |
| POST | `/queue/{id}/dismiss` | Mark “not a duplicate” |
| POST | `/scan` | Retroactive scan across all candidates |
| GET | `/history` | Merge audit trail |

### Other

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST/GET | `/api/employees` | Employee CRUD |
| POST/GET/PATCH | `/api/referrals` | Referrals + status + analytics |
| GET | `/api/shortlists`, `/api/shortlists/{id}` | Shortlists CRUD |
| GET | `/api/analytics/overview` | Dashboard stats (parallel queries) |
| GET | `/api/activity` | Activity log |
| GET | `/health` | DB connectivity |
| WS  | `/ws/{jwt}` | Real-time events |

---

## Frontend pages

| Route | Purpose |
|-------|---------|
| `/` | Landing page |
| `/login`, `/login/callback` | Email + Google login, OAuth code handler |
| `/dashboard` | Bento grid overview |
| `/candidates`, `/candidates/[id]` | Directory (Active / Merged / History) + profile + “Find similar” |
| `/search` | NL search (parsed intent + ranked list) |
| `/upload` | Drag-and-drop resume uploads (single + batch) |
| `/jobs`, `/jobs/[id]` | Job CRUD + AI matching |
| `/compare` | Side-by-side candidate-vs-job metrics |
| `/dedup` | Pending / Merged / Dismissed dedup queue |
| `/shortlists`, `/shortlists/[id]` | Shortlist management |
| `/referrals`, `/referrals/analytics` | Referrals + funnel/department charts |
| `/analytics` | Platform analytics |
| `/activity` | Audit timeline |

---

## WebSocket events

Subscribe at `ws(s)://<api-host>/ws/{jwt}`. Payloads are JSON.

| Event `type` | Trigger |
|--------------|---------|
| `INGESTION_COMPLETE` | Resume parsed/saved (or auto-merged) |
| `DEDUP_UPDATE` | `AUTO_MERGE`, `MANUAL_REVIEW_QUEUED`, `SCAN_MATCH_FOUND`, `SCAN_COMPLETE` |
| `JOB_CREATED` | New job opening |
| `JOB_MATCH_COMPLETED` | AI matching finished |
| `REFERRAL_CREATED`, `REFERRAL_STATUS_UPDATED` | Referral lifecycle |

The client (`frontend/providers/websocket-provider.tsx`) maps these to toasts and auto-reconnects after 3 s on close.

---

## Deployment process

### A. Database (Supabase)

1. Create a Supabase project.
2. In **SQL editor**: `CREATE EXTENSION IF NOT EXISTS vector;`.
3. Use the **Connection pooler** URL (Transaction mode, port `6543`) as `DATABASE_URL`. The backend is wired specifically for this:
   - `NullPool` — pgbouncer handles pooling.
   - `statement_cache_size = 0` and `prepared_statement_cache_size = 0`.
   - Per-connection unique prepared-statement names to avoid pgbouncer collisions.
   - SSL context with `verify_mode = CERT_NONE` (Supabase requirement).

### B. Backend (Render)

1. Create a **Web Service**, connect this repo, leave **Root Directory** empty.
2. **Build:** `pip install -r backend/requirements.txt`
3. **Start:** `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`
4. Environment:
   - `PYTHON_VERSION=3.11.x` (3.14 breaks pinned SQLAlchemy/asyncpg combos).
   - `DATABASE_URL` — Supabase pooler URL.
   - `JWT_SECRET`, `GEMINI_API_KEY`, `GROQ_API_KEY`.
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` (production callback).

### C. Frontend (Vercel)

1. Import the repo on Vercel.
2. **Framework:** Next.js. **Root Directory:** `frontend`.
3. Environment: `NEXT_PUBLIC_API_URL=https://<your-render-app>.onrender.com`.
4. Deploy. The WS URL is derived automatically.

### D. Google OAuth setup

1. **Google Cloud Console → APIs & Services → Credentials** → create an **OAuth 2.0 Client ID** (Web Application).
2. Authorized redirect URIs:
   - `http://localhost:3000/login/callback`
   - `https://<your-vercel-app>/login/callback`
3. The OAuth consent screen only needs the **`openid email profile`** scopes — no Gmail or Drive scopes are required.
4. Add test users (or publish the consent screen).

### E. Release flow

```
local change ──► git push ──► GitHub
                                │
              ┌─────────────────┼─────────────────┐
              ▼                                   ▼
      Render auto-deploy               Vercel auto-deploy
      (backend service)                (frontend project)
              │                                   │
              ▼                                   ▼
       new uvicorn rev                 new Next.js build
              │                                   │
              └────────► Supabase (shared DB) ◄───┘
```

---

## Project structure

```
breach-26-main/
├── backend/
│   ├── main.py                  # FastAPI app + router includes
│   ├── requirements.txt
│   ├── alembic/                 # migrations (incl. enable_pgvector, google tokens)
│   ├── api/                     # auth, ingest, candidates, search, jobs, dedup,
│   │                            # shortlists, referrals, employees, analytics,
│   │                            # activity, health, ws
│   ├── core/
│   │   ├── auth.py              # JWT + bcrypt + get_current_user
│   │   ├── oauth.py             # Google OAuth code exchange (login scopes)
│   │   ├── config.py            # pydantic-settings (env loading)
│   │   ├── database.py          # async engine + Supabase pooler config
│   │   └── websocket_manager.py # singleton ConnectionManager
│   ├── models/                  # SQLAlchemy ORM (UUID + Timestamp mixins)
│   ├── schemas/                 # Pydantic request/response models
│   └── services/
│       ├── workflows/ingestion_graph.py
│       ├── parsing/  extractor · gemini_parser · embedding
│       ├── dedup/    blocker · scorer · engine · merger
│       ├── search/   query_analyzer · semantic_search
│       ├── jobs/     job_matching_engine
│       ├── candidates/similarity
│       └── activity.py
│
├── frontend/
│   ├── app/                     # Next.js 16 App Router (pages above)
│   ├── components/              # layout (sidebar, topbar) + ui (shadcn-style)
│   ├── providers/               # auth-provider, websocket-provider
│   └── lib/                     # api.ts (cache + prefetch), types.ts, utils.ts
│
├── ARCHITECTURE.md              # this file
└── README.md                    # quick start + overview
```
