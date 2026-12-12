# Rail Media — Deployment

Two targets: a **single-node pilot** (ready now, containerized) and the **scale path**
(managed storage/CDN/queue). The code is written so the move from one to the other is
configuration, not a rewrite.

---

## 1. Pilot — `docker compose up`

Runs the whole thing (API + Rail Radio + Rail Feed UIs) on one container with a
persistent volume. Good for a demo, a design partner, or an early pilot.

```bash
cp .env.example .env            # set RAIL_UPLOAD_SECRET and RAIL_BASE_URL
docker compose up --build       # serves on :4000
# seed demo content (optional):
docker compose exec rail-media node seed.mjs
# open http://localhost:4000/radio.html  and  /feed.html
```

What it uses:
- **Catalog:** SQLite on the `/data` volume (the schema mirrors `schema.sql`).
- **Objects:** media files on the same volume.
- **Transcode/render:** ffmpeg inside the container, inline worker.

Put it behind a TLS terminator (Caddy/Nginx/ALB) and set `RAIL_BASE_URL` to the public
`https://` origin. That's a real, working deployment for low-to-moderate volume.

---

## 2. Scale path

As watch-time grows, three things move off the single node. Each is isolated behind an
interface that already exists in the code.

### a. Objects → S3 + CDN
- Set `RAIL_STORAGE=s3`, `RAIL_S3_BUCKET`, AWS creds; `npm i @aws-sdk/client-s3`.
- `src/storage.s3.js` implements the same interface as the local store (put / get /
  stream / sign). **One remaining step:** the S3 object calls are async, so the read
  routes and worker that call them need `await` added (they're sync for the local
  store). It's a bounded change confined to `server.js` read handlers and `worker.js`.
- Front the bucket with **CloudFront**. Then hand clients CDN URLs (signed cookies or
  signed URLs) instead of streaming bytes through the app — egress is the main cost and
  the CDN is what makes it cheap. The app keeps minting tickets; the edge enforces them.

### b. Catalog → PostgreSQL
- `schema.sql` is the production Postgres schema (uuid, jsonb, enums, partial indexes).
- The reference app runs SQLite via `src/db.js`. To move to Postgres, point a `pg` pool
  at `DATABASE_URL`, run `schema.sql`, and swap the thin query layer in `db.js`
  (the queries are standard SQL). Managed Postgres (RDS / Cloud SQL / Azure) with a read
  replica covers the catalog comfortably.

### c. Transcode/render → a worker fleet off a queue
- Today the worker drains inline (`src/worker.js`, `POST /v1/admin/drain`, and a timer).
- At scale, push `transcode_jobs` (and `avatar_renders` / `filter_jobs`) onto SQS/PubSub
  and run a pool of workers; autoscale on queue depth. CPU pool for audio transcode,
  **GPU pool** for avatar render + Rail Filter (see `RENDER_TIER.md`). Jobs are already
  idempotent on `(id, attempt)`.

---

## 3. Topology at scale

```
 clients ──► CDN (CloudFront) ──► S3 (HLS segments, MP3s, art)
     │                                  ▲
     └────► API (stateless, N pods) ────┤ writes objects, mints signed tickets
                 │   │                   │
                 │   └── Postgres (catalog, + read replicas)
                 └────── Queue ──► transcode workers (CPU)
                                    render workers   (GPU: avatar + Rail Filter)
```

## 4. Operational notes
- **Secrets:** `RAIL_UPLOAD_SECRET` signs upload + playback tickets — rotate via a
  secrets manager, not the compose file.
- **Backups:** snapshot the catalog (Postgres automated backups) and enable S3
  versioning + lifecycle (raw sources → cold storage after transcode).
- **Health:** `GET /healthz`. Put it on the load balancer's health check.
- **Scaling cost tracks watch-time** (CDN egress + transcode), not catalog size — a big
  back-catalog is cheap to host.
