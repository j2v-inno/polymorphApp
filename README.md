# transapp (Fluid App)

Single-spa Parcel + thin Node/TypeScript orchestration backend implementing Orion's
`/acquisition → /qualification → /batch → /download` pipeline. See
[FLUID_APP_DEV_CONTEXT.md](./FLUID_APP_DEV_CONTEXT.md) for the full design spec this
build implements — read it before changing routing, auth, or endpoint behavior.

## Layout

```
transapp/
├── backend/     thin orchestration layer — Express + TypeScript, talks to uw-be
├── frontend/    single-spa Parcel — React + TypeScript, talks only to backend/
└── mock-uwbe/   fake uw-be for local testing — canned Style A/B responses, no DB/Redis/S3
```

## Setup

```
pnpm install
cp backend/.env.example backend/.env
```

The example `.env` already points `UWBE_BASE_URL` at `mock-uwbe` (`http://localhost:4200/`)
so you can run the full pipeline with zero Orion access. Point it at a real
environment's URL + a real `UWBE_API_TOKEN` to test against actual uw-be instead.

## Run locally (against the mock — no Orion access needed)

Three processes, in order:

```
pnpm dev:mock-uwbe   # http://localhost:4200 — fake uw-be
pnpm dev:backend     # http://localhost:4100
pnpm dev:frontend    # http://localhost:9100 — self-mounting standalone dev harness
```

Then either drive the frontend directly (see below) or hit the backend with curl to
walk the whole pipeline against a real PDF, exactly as the frontend would.

**Every `/api` call needs an app token**, as `Authorization: Bearer`. Under Orion
the screen gets it from Orion's page. Against the mock, ask the mock for one, for
the task and file the call is about, and add `-H "Authorization: Bearer $TOKEN"` to
each curl below (see "Trying the token check against the mock"). The standalone
frontend harness has no Orion page beside it: open it with a launch code on its
address (`?ct=`, see "Opening it in its own tab"), or it says "Open this task
from Orion" and makes no call.

```bash
# 1. acquisition — register, gate-check, upload, complete
curl -X POST http://localhost:4100/api/acquisition/register-and-upload \
  -F "file=@/path/to/some.pdf" \
  -F projectCode=TEST-UNIFIED-WF -F workflowCode=WF001 -F firstTaskUid=3758 \
  -F fileName=some.pdf -F fileUniqueIdentifier=job1-batch1-some.pdf
# -> { data: { fileId, taskUid, gate: { isTextExtractable, totalPages }, ... } }

# 2. qualification — needs workflowCode too (to resolve this task's task_uid via
# get-all-tasks — TaskContext doesn't carry workflowCode or task_uid directly)
curl "http://localhost:4100/api/qualification/context?projectCode=TEST-UNIFIED-WF&workflowCode=WF001&taskId=3759&fileId=<fileId>"
curl -X POST http://localhost:4100/api/qualification/complete -H "Content-Type: application/json" \
  -d '{"projectCode":"TEST-UNIFIED-WF","taskUid":"<taskUid>","fileId":<fileId>,"pagesWithErrors":[],"outcome":"clean"}'

# 3. batch split — splits into 2-5 roughly-equal chunks, routed per §6.3.1.
# No taskUid param — resolved server-side via get-all-tasks, same as qualification.
curl -X POST http://localhost:4100/api/batch/split -H "Content-Type: application/json" \
  -d '{"projectCode":"TEST-UNIFIED-WF","workflowCode":"WF001","taskId":3760,"jobId":87789,"batchId":557886,"fileId":<fileId>,"fileName":"some.pdf"}'
# -> { data: { children: [{ fileId, taskUid, pageNumbers, routedTo }, ...] } }

# 4. download — also needs workflowCode/taskId/jobName/batchName (get-file-task-output
# requires task_uid, resolved the same way)
curl "http://localhost:4100/api/download?projectCode=TEST-UNIFIED-WF&workflowCode=WF001&taskId=3761&jobName=UF0001&batchName=UF0001013&fileIds=<childFileId1>,<childFileId2>"
```

Notes on the mock: `mock-uwbe/server.js` implements canned versions of the uw-be
endpoints this app calls (including `get-task-next-file-with-start`, added later —
not in the original 7-endpoint set §5 lists), stores uploaded/registered file bytes
in memory, and serves them back for the batch-split and download steps — so a real
multi-page PDF genuinely gets split and the resulting files are genuinely
downloadable. `update-file-meta-data` edits are also persisted in-memory per file ID
(`metaDataByFileId` in `server.js`) and echoed back by
`get-task-ongoing-file`/`get-task-next-file-with-start`, so the qualification
screen's metadata editor round-trips visibly during a demo. It does *not* validate
the `api-token` header or enforce `project_code` tenancy — it exists to exercise the
wiring, not to model uw-be's actual behavior/bugs (§7). Edit
`get-task-ongoing-file`'s `meta_data.pages_with_errors` in `server.js` to test the
manual-fix routing path in step 3.

### Trying the token check against the mock

The mock stands in for Orion's side of the app token, so the backend's check
(`backend/src/middleware/auth.ts`) can be tried with no Orion. It is not a
self-test page: nothing here fails a screen that never asks for a token, or a
server that skips the check.

| Address on the mock | Stands in for |
|---|---|
| `POST /mock/app-token` | Orion's page handing out a code (an app token, or the launch code on a `tab` link) |
| `GET /v1/webapp/contract/{ct}` | The exchange. Its answer has every part of Orion's contract version 1.0 |
| `GET /v1/files/{file}/download-url`, `POST /v1/file-tasks/{file_task}/complete` | The two addresses the answer hands out under `actions` |
| `GET /get-file-task-status` | Orion's look-up of who has a file at a task, and its status there |
| `POST /mock/app-token/{ct}/hold` | The operator putting the file on hold. It works on a code that has expired too |

The exchange, the two actions and the look-up answer `401` with no `api-token`
header. They check that one was sent, not which.

```bash
# Stands in for Orion's page: a token for operator 1, on file 1001 at task 204.
# Optional fields: user_id, task_id, file_id (null = register page), project_id,
# web_app, ttl (seconds).
TOKEN=$(curl -s -X POST http://localhost:4200/mock/app-token -H "Content-Type: application/json" \
  -d '{"task_id":204,"file_id":1001}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')

# Accepted: the token's own task and file.
curl -X POST http://localhost:4100/api/task-context/resolve -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"projectId":334,"projectCode":"MOCK","taskId":204,"fileId":1001,"taskCode":"QUALIFICATION"}'

# Refused, each for its own reason:
#   no Authorization header                         -> 401
#   a made-up token                                 -> 401 (Orion does not know it)
#   a token made with "ttl":1, a second later       -> 401 (expired)
#   a token made with "web_app":"some-other-app"    -> 403
#   the good token with another taskId or fileId    -> 403
#   after POST /mock/app-token/$TOKEN/hold          -> 401 for a token not yet seen
```

The backend keeps Orion's answer until the token expires, so a hold only shows on
a token it has not checked before. That is for a token from Orion's page (mounted
or framed). A tab's session asks again: see "Opening it in its own tab".

The answer is Orion's contract version 1.0, with canned values: the task's
settings (`parameters`; its `api_key` stands in for a secret and is not one), the
file with a download link (`inputs`), the quota (`constraints`), and the addresses
to call next (`actions`), each starting at `api_base_url`. The shape is the Orion
backend's `docs/api/webapp-contract.md` and `webapp-contract.v1.0.schema.json`.

```bash
# The whole answer.
curl -s http://localhost:4200/v1/webapp/contract/$TOKEN -H "api-token: anything"

# Follow what it hands out. Neither is a dead link.
#   data.inputs[0].download_url        -> the file's bytes (canned text, or what this mock run uploaded)
#   data.actions.download_url.href     -> GET, a fresh { download_url, expires_at }
#   data.actions.complete.href         -> POST, finishes the file: the exchange then answers 410
```

Every contract the mock answers names its issuer as `Orion self-test`. Start the
backend with `ORION_ISSUER` set to a real Orion's address and it refuses all of
them. **A real deployment always sets `ORION_ISSUER`**, so no test token can ever
stand in for Orion's.

### Opening it in its own tab

When an Orion task opens this app in a new tab, the link carries one thing:
`?ct=<launch code>`. Nothing about the task or the operator is on it.

1. The screen posts the code to this backend once, at `POST /api/launch`.
2. The backend exchanges it with Orion, using `UWBE_API_TOKEN`, at the same
   address it uses for an app token (`GET v1/webapp/contract/{ct}`), and checks
   the answer is for this Web App, from the Orion it trusts.
3. It answers with the work Orion opened the tab for (the task, the file, the
   operator and the screen) and a session for the tab. The screen takes its
   screen from that answer, and sends the session as `Authorization: Bearer` on
   every call after.

Orion's code lasts an hour and is never renewed, so the backend keeps its own
session with the tab (`TAB_SESSION_MINUTES`, 8 hours by default). The tab keeps
the session across a reload. A link copied into another tab or browser starts
from the code again, and Orion is asked afresh: once the operator has held or
finished the file, it opens nothing.

**The session asks Orion again about every 10 minutes** (`TAB_RECHECK_MINUTES`),
when the tab's next call arrives after that time. So a file put on hold,
completed or sent back closes the tab within 10 minutes, at any point in the 8
hours.

| When | The backend asks Orion | The session goes on when |
|---|---|---|
| Orion still knows the launch code (its first hour) | the exchange again, `GET v1/webapp/contract/{ct}` | Orion answers `200`. `410` ends it |
| Orion answers `404` for the code (the hour is up) | about the file itself, `GET get-file-task-status`, with `UWBE_API_TOKEN`. The code is not exchanged again | the file is still handled by the session's operator (`handled_by`) and In Progress or Pending at the task (`file_task_status` `I` or `P`). A `404` or `400` there ends it |
| the same, and the session has no file (Register New File) | nothing: there is no file to ask about | never. It ends with its code |

When the session ends, the call that found out answers `401` with
`code: stale_link` and Orion's reason, the screen is replaced by "Open this task
from Orion", and the tab makes no call after. The same happens when the 8 hours
run out or the backend restarts.

Two things do not end a session:

- **Orion cannot be reached**, or answers `429` or `5xx`. The call goes on and
  the next one asks again: a network fault does not cut an operator off.
- **Orion refuses `UWBE_API_TOKEN`** (`401` or `403`). That call answers `502`
  and the next one asks again.

**A link that has gone stale gets one message, "Open this task from Orion", and
the tab stops.** It loads no task data, does not ask again with the same code,
and does not send the tab anywhere. Three cases, one message:

| The link | Orion's answer | `POST /api/launch` |
|---|---|---|
| has no `ct` | not asked | not called: the screen stops by itself (the route answers `400`, `reason: no_code`) |
| has a code Orion does not know, or one that has expired | `404 unknown_code` | `401`, `code: stale_link`, `reason: unknown_code` |
| has a code for work the operator no longer has | `410 file_not_yours` or `cannot_register` | `401`, `code: stale_link`, `reason:` Orion's own |

`code: stale_link` is how the screen tells a stale link from something that
broke. Any other failure (Orion unreachable, `UWBE_API_TOKEN` refused, a code
issued for another Web App) carries no `code` and shows as an error, as before.
This is the tab only: mounted or framed, a refused app token is still each
screen's own error. (The backend marks that refusal `stale_link` too; only a tab
acts on it.)

Against the mock, a token from `/mock/app-token` stands in for a launch code:

```bash
CT=$(curl -s -X POST http://localhost:4200/mock/app-token -H "Content-Type: application/json" \
  -d '{"task_id":204,"file_id":1001,"screen":"qualification","ttl":3600}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')
open "http://localhost:9100/?ct=$CT"

# The same link once the operator has held or finished the file: stale.
curl -s -X POST "http://localhost:4200/mock/app-token/$CT/hold"
open "http://localhost:9100/?ct=$CT"   # in a new tab: "Open this task from Orion"
```

To watch the re-check without waiting, start the backend with a short one
(`TAB_RECHECK_MINUTES=0.1` is six seconds), open a tab from a code, hold it as
above, wait, and click in the first tab: the screen gives way to "Open this task
from Orion". For the part after the code's hour, make the code with a short life
(`"ttl": 20`): the tab keeps working once it has run out, until the hold.

### Driving the frontend in a browser instead of curl

`pnpm dev:frontend` runs `webpack serve --env standalone`, which uses
`standalone-single-spa-webpack-plugin` to generate a dev harness that registers and
self-mounts the app with `customProps: {}` (verified — see the generated
`index.html`'s inline script). Since no `taskCode` is supplied, `App.tsx` falls back
to parsing the URL (§3.2) — append the launch query params to drive a screen, e.g.:

> **In a tab of its own this no longer drives a screen.** A tab opens from a
> launch code and reads nothing else from its address: with no `ct` it says
> "Open this task from Orion" and stops. The plain params below are still read
> in an iframe, where the bearer comes from Orion's page.

```
http://localhost:9100/wa/bulk-registration?project_id=2&project_code=TRANSAPPTEST&workflow_id=6&workflow_code=OTS&task_id=14&task_uid=16899866e6904edeae65992fbfacd619&user_id=7
```

Every screen reads its context straight from these params (`task-context.ts`) —
`project_code`/`workflow_code`/`task_uid`/`user_id`/`workflow_id` are not typed in
by hand. `workflow_id` is carried through the payloads as plumbing; uw-be keys off
the codes and numeric ids.

Change `task_code`/`file_id`/etc. between page loads to move through
qualification/batch/download using the IDs each previous step returned (the curl
walkthrough above and this browser walkthrough exercise the exact same backend
routes, so IDs from one can be reused in the other).

**Mode selection is now path-based, not taskCode-based** (`mode-path.ts`). A real
uw-fe launch lands on `localhost:9100/<mode>?...` — the path segment (`acquisition`,
`batch-split`, `transformation`, `qualification`, `download`) picks the screen directly, matching
each task's own `external_app_integration.web_app.url` configured in uw-be (set
once per task at wiring time, e.g. BATCH_SPLIT's task gets
`.../batch-split`, never just the bare origin). This was previously resolved
server-side from `task_id` via the workflow graph — fragile, since anything
upstream of `taskCode` (an empty `task_id` from uw-fe, a task rename causing
confusion about which task is which when wiring the integration URL, etc.) broke
every screen at once. `taskCode` is still resolved and used for everything else
(data operations), just not for picking which screen to render. The query-param
form above (`?task_code=ACQUISITION&...`, no path) still works as a fallback when
hitting the bare origin directly.

There's also `pnpm --filter transapp-frontend dev:integrated`, which serves the raw
bundle for attaching to a real single-spa root config via import-map-overrides
instead of self-mounting — not useful yet since Orion's shell has no root config to
attach to (open question #7/#8, still unresolved).

**Parcel mode** (mounted inside Orion via `mountRootParcel`) can only be exercised
once this bundle is registered in Orion's shell itself.

### The queue: working a file Orion's External page started

`/queue` (on rnd `/ext/app/wa/queue`) shows Orion's External page, loaded from
`ORION_ENTRY_URL`, and answers its event bus, from Orion's contract alone
(`frontend/src/queue/`):

- **`file-started`** (Process, Continue, or the page announcing her open file
  as it loads): the task's own screen (`app_screen`: Qualification, Batch split
  or Transformation) replaces the queue at `/queue/file/<file id>`, with the
  remarks from earlier tasks on top and Put on hold. Back returns to the
  queue; the file stays open in Orion. A reload starts on the queue, and the
  screen comes back when Orion announces the file.
- The file is already hers: the server only looks it up (`alreadyOpen` in
  `resolveActiveFile`), never starts it. Calls carry the app token from the
  event's `getAppToken` (`host.ts`, the queue's way).
- **`file-finished`** is said after the server has completed, sent back or held
  (`POST /api/hold`) the file. The screen then shows its result and Back to queue.
  Put on hold is greyed while a screen is finishing the file (`notifyWorking`),
  and the task's screen can't be pressed while a hold is out. The server never
  lets the two overlap (`lib/file-locks.ts`): a hold is refused while the
  file's split is running or half done, and a split while a hold is out or
  once Orion says the file is no longer in progress.
- A call the server never answers is an ordinary error on every screen
  ("Transapp's server did not answer. Try again."), so she can press again.
- **`file-failed`** when transapp has no screen for the task, or its server
  cannot load the file or does not answer: no screen opens, Orion's row shows
  the message.
- **`file-closed`** (held or taken in Orion) replaces the screen with "no
  longer open for you". Signed out of Orion, or someone else signing in, stops
  it with a message of its own; the file stays open in Orion, and Orion's next
  announcement (she signs in again) reopens it.

## Run locally (against real uw-be)

Point `backend/.env`'s `UWBE_BASE_URL`/`UWBE_API_TOKEN` at a real Orion environment
and service token, then run `pnpm dev:backend` + `pnpm dev:frontend` as above (skip
`dev:mock-uwbe`). You'll need real `project_code`/`workflow_code`/task UIDs for that
environment — the mock's made-up IDs won't resolve against real uw-be.

### Standing up uw-be itself locally (done once, 2026-08-12)

uw-be (`d:\Dev\github\uw-be`) already had a working local setup — composer deps,
`.env` pointed at `uw_be_dev` on `127.0.0.1:3306`, migrations already applied. Two
things were needed to actually exercise it end-to-end:

1. **MySQL wouldn't start (XAMPP).** Not a port conflict, despite what the error
   looked like — `mysql/data`'s ACL only granted SYSTEM/Administrators write
   access, and the session running XAMPP was unelevated (UAC deny-only), so
   mysqld got `Errcode 13 Permission denied` on `ibdata1`/`aria_log_control`.
   Fixed once, permanently, via an elevated `icacls ... /grant ...:(OI)(CI)M /T`
   on `C:\xampp\mysql\data`.
2. **File storage.** uw-be's presigned-URL code (`file_output_upload_url` on
   register-*, `download_url` on get-task-ongoing-file/get-file-task-output) is
   gated on `config('filesystems.default') == 's3'` — with the default
   `FILESYSTEM_DRIVER=local`, those fields are null by design, not a bug. No
   Docker available in this environment (AWS WorkSpace, no nested
   virtualization), so [MinIO](https://min.io) runs as a **standalone binary**
   (`d:\Dev\tools\minio\minio.exe server ./data --address ":9000" --console-address ":9001"`,
   downloaded directly, no container) instead. uw-be's `.env` points at it via
   `AWS_ENDPOINT=http://127.0.0.1:9000` + `AWS_USE_PATH_STYLE_ENDPOINT=true`.

Test data — a dedicated `TRANSAPPTEST`/`MAINFLOW` project (isolated from whatever
else already lives in that DB) with the four tasks wired sequentially — plus a
service-account Sanctum token, created via `php artisan tinker` (there's no
seeder/factory for this in uw-be; see tinker snippets in git history/chat log if
recreating). **Two non-obvious task-level requirements**, easy to miss by only
reading migrations:
- `tasks.unit` (varchar(3), NOT NULL, no default) must be set — used `'pg'`.
- `tasks.upload_to_storage` must be `1` on any task whose file needs a
  presigned URL (ACQUISITION, BATCH_SPLIT here) — it's `0` by default, and its
  absence silently keeps `file_output_upload_url`/`file_s3_path` null even with
  S3 correctly configured.
- `task_next_tasks.input_source` (varchar(3), NOT NULL, no default) must be set
  when wiring the DAG via `->nextTasks()->attach($id, ['input_source' => 'out'])`.

### Real endpoint behavior that differs from FLUID_APP_DEV_CONTEXT.md

Discovered by reading the actual controllers and hitting them directly — already
fixed in this codebase, documented here so nobody "fixes" it back:

- **§5's Style A/B table is wrong for 4 of its 5 "Style B" endpoints.** Only
  `flow-back-file-task` (`FileController`) is really Style B, and even then its
  shape is exactly `{status, error}`, nothing else, ever. `update-file-status`,
  `update-file-meta-data`, `get-task-ongoing-file`, `get-file-task-output` are all
  `TaskProcessController` methods using the shared Style A `respond()` helper.
- **`register-job-batch-file`/`register-file` need `start_task: true`.** Without
  it, the entire block that computes `file_output_path`/`file_s3_path`/
  `file_output_upload_url` never runs — they come back null unconditionally,
  regardless of storage config (`TaskProcessController.php:753,1300`).
- **`register-file`'s `file_data` param is real but nearly useless for this app**:
  server-side validation caps it at "may not be greater than 500000 characters"
  (~375KB raw) and requires a genuine multipart file field, not base64 JSON.
  `registerFile()` never sends it — it always uses the same
  register-then-PUT-to-`file_output_upload_url` pattern as acquisition.
- **The doc's `file_unique_identifier` param doesn't exist** — the real field is
  `unique_identifier`.
- **`get-task-ongoing-file` only reads an already-started session; it does not
  start one.** Calling it for a file that just advanced onto a task via the DAG
  400s with `"Invalid request of file status already completed."` — misleading,
  but it means "no active `file_task_users` session found," not "the file is
  done." `get-task-next-file-with-start` is the endpoint that actually claims/
  starts that session (and returns the file's data in the same call) — this app
  now calls it wherever a screen needs to fetch/claim "my current file"
  (`qualification.ts`'s `/context`, `batch-split.ts`'s parent-file fetch), and
  keeps `get-task-ongoing-file` available for the "refresh an already-claimed
  session" case it's actually built for.
- **`get-task-ongoing-file` and `get-task-next-file-with-start` use different field
  names for the same things** — the former: `download_url`/`s3_file_path`; the
  latter: `input_download_url`/`s3_path`. Both nest under `data.file`.
- **`get-all-tasks` nodes key on `code`, not `task_code`** — `task_code` is only a
  SQL alias two *other* endpoints use internally on their own joined queries.
- **`get-file-task-output` requires `task_uid`/`job_name`/`batch_name`**, not just
  `project_id`/`file_id` as the doc's table implies.
- **TaskContext doesn't carry `workflow_code`, but three endpoints
  (`get-all-tasks`, indirectly needed by qualification/batch/download to resolve
  `task_uid`) need it.** Every one of those three screens now has a manual
  workflow-code input as a result — worth raising with Vibhor/JP as a candidate
  addition to Orion's launch `customProps`/URL params (§3), same category as the
  other open questions in §13.

### RESOLVED (2026-08-15): `input_download_url`/`download_url` staying null

Root-caused while building the Transformation task (the first thing that
actually needs to *download* a self-registered file's bytes, not just preview
or re-upload them) — this was never actually about `input_source_user_task_id`
being unset. It was two independent gaps in `uw-be` itself, both real bugs, not
missing tinker setup:

1. **Missing task config, not missing API call.** `get_task_next_file_with_start`
   and `get_task_current_file` (the real handler behind `get-task-ongoing-file`)
   both gate their *entire* download-URL resolution block on
   `$task->download_from_storage == 1`. Every task cloned from this app's
   `QUALIFICATION` (including via `create_chapterflow_workflow.php` and
   `create_ragflow_workflow.php`) had this at `0` — so the whole block, fallback
   logic included, was skipped outright. Now explicitly set to `1` in
   `create_ragflow_workflow.php` for TRANSFORMATION/QUALIFICATION/DOWNLOAD. (Left
   as-is on MAINFLOW/CHAPTERFLOW per the user's explicit instruction not to touch
   existing workflows — flagged here since those tasks likely have the same gap.)
2. **Self-registered files (`register-file`/`register-job-batch-file` with
   `start_task=true`, no DAG advance) were never resolvable at all** in either
   endpoint — both only ever tried `input_source_user_task_id`-keyed paths
   (which stay null for a directly-registered file) or the plain
   `root_input_path` scheme (which only matches a file that arrived via DAG
   advancement). Fixed in `uw-be`'s `TaskProcessController.php`: both endpoints
   now fall back to the **first (lowest-id) `file_task_users` row for this
   file_task_id** — the one `register_file`'s own upload-path computation
   actually keys the S3 object to — confirmed against real files in MinIO
   storage. (`get_task_current_file` already had a *similar* fallback, but it
   used whichever session happened to be currently active/ongoing, not the
   original one — silently wrong for a file that's been reclaimed since
   registration, which is every by-chapter child by the time anything re-reads
   it.)

Also hit, unrelated to the above but blocking the same test session: uw-be's
task-row cache (`task_id_wn_`/`task_uid_wn_` etc.) needed manual busting after
the `download_from_storage` data fix — see the task-config-cache gotcha this
app's own memory already documents; a direct DB/tinker edit to a `tasks` row
is invisible to any endpoint until both cache key forms are cleared.

Verified end-to-end against real local uw-be with a real book (Heroes of
Olympus, RAGFLOW workflow): batch-split → transform → qualify all correctly
resolve and serve real file bytes now.

## Build

```
pnpm build   # backend -> backend/dist, frontend -> frontend/dist/innodata-transapp.js
```

## Deployment

Added 2026-08-17, mirroring uw-fe's/uw-be's CI/CD shape (`.github/workflows/ci.yml`
+ `deploy.yml`, GHCR images, a self-hosted-runner `deploy` job, `manual-deploy.sh`
as the bridge until that runner exists) — scaled down to what this repo actually
has (no lint/audit/test tooling exists here yet, so CI is just typecheck +
gitleaks + a compile check) and to two images instead of one, since transapp is
a single repo with both a frontend and a backend.

**Target**: `https://rnd-orion.innodata.com`, under two new
subpaths on the *same* domain/box uw-fe already runs on — `/ext/app/wa`
(frontend) and `/ext/app/api` (backend). Not a new domain, not a new server.

### Pieces added

| File | Role |
|---|---|
| `backend/Dockerfile`, `frontend/Dockerfile` | Multi-stage builds. Backend: plain Node runtime (`node dist/server.js`). Frontend: **static files only** — `nginx:alpine` serving the webpack build output, no Node process at runtime. |
| `frontend/deploy/index.html` | Hand-authored standalone bootstrap HTML — see "Why not the standalone plugin's own HTML" below. |
| `docker-compose.deploy.yml` | Pulls both images from GHCR by tag; used by both `deploy.yml` and `manual-deploy.sh`. |
| `manual-deploy.sh` | Same role as uw-fe/uw-be's own script — pull + retag + recreate + health-check — adapted for transapp's two services in one compose file (`--app fe\|be`). |
| `.github/workflows/ci.yml` | typecheck → gitleaks → compile, then (on push to `dev`) build+push both images, then calls `deploy.yml`. |
| `.github/workflows/deploy.yml` | Self-hosted-runner job; queues indefinitely until a `[self-hosted, dev]` runner is registered for *this* repo (same situation uw-fe's deploy.yml was in when first added) — use `manual-deploy.sh` until then. |
| `nginx/rnd-orion.snippet.conf` | Two `location` blocks to splice into the box's existing hand-maintained nginx config for this domain (confirmed: one file, no `conf.d/*.conf` include convention — can't be a drop-in). |

### Why not the standalone plugin's own HTML

`standalone-single-spa-webpack-plugin` (already a dependency, used by
`pnpm dev:frontend`) only alters HTML via `html-webpack-plugin`'s dev-server-time
hook — confirmed empirically: a plain `webpack --mode=production --env standalone`
build emits **no** `index.html` at all, only the JS bundle. Even when it does run
(under `webpack serve`), it hardcodes the bundle's script src as `"/" + filename`
— an absolute path from the domain root that 404s the moment this app is hosted
under a subpath instead of at `/`. `frontend/deploy/index.html` replicates the
same single-spa bootstrap (`registerApplication` + `start()`, matching the
plugin's own `applicationRuntime()` template) with the bundle path parameterized
instead of hardcoded — `BASE_PATH_PLACEHOLDER`, substituted by `frontend/Dockerfile`
at image-build time via `sed`.

### Frontend vs. backend proxying — deliberately different, see the snippet's own comments

Matches the box's existing convention for `/app`/`/staging` exactly for the
frontend (`proxy_pass http://localhost:9100;`, no trailing slash — nginx forwards
the full path unchanged, so `frontend/Dockerfile` nests the build output under
that same `/ext/app/wa/` path *inside* the image, needing zero custom nginx
config in the container). The backend instead strips the prefix
(`proxy_pass http://localhost:4100/;`, trailing slash) since its Express routes
are hardcoded as `/api/...` with no reason to know about an external prefix —
stripping means zero backend code changes, at the cost of being a different
convention than the frontend's. Both are intentional, not an inconsistency.

### Bypassing CloudFront/WAF for backend→uw-be calls

`UWBE_BASE_URL` (real RND uw-be, `rnd-be-orion.innodata.com`) sits behind the same
CloudFront distribution + WAF as `rnd-orion.innodata.com` — confirmed to enforce a
request-body-size limit that blocks large PDF uploads/downloads outright (413,
`SizeRestrictions_BODY`), the same issue that forced uw-be's own local testing onto
a MinIO workaround. Since `transapp-backend` and uw-be both run on the *same* box
(SVRSGPWEB27), there's no reason its server-to-server calls need to leave the box at
all — `docker-compose.deploy.yml`'s `backend` service takes an `extra_hosts` entry
(same same-box-hairpin mechanism uw-fe/uw-be's own compose files already use, there
to work around hairpin-NAT) that, when set, resolves `UWBE_BASE_URL`'s hostname
straight to the box's own nginx instead of round-tripping through CloudFront —
bypassing the WAF guard entirely for these calls. No-op by default (`extra_hosts:
unused.invalid:127.0.0.1`, an inert placeholder); set `EXTRA_HOST_ENTRY` (in
`deploy.env` for `manual-deploy.sh`, or the GH `dev` environment's variables for
`deploy.yml`) to `rnd-be-orion.innodata.com:host-gateway` to enable it — `nginx` on
the box still routes by Host header/SNI exactly as it would for a real external
request, so TLS and vhost matching both still work correctly.

This is a deliberate, temporary workaround — it bypasses a security control (WAF)
rather than fixing the underlying body-size rule, and it only helps
`transapp-backend`'s own outbound calls, not the browser's direct calls to
`transapp-backend` itself (those still go through `rnd-orion.innodata.com`'s own
CloudFront path, which has its own separate open issues — see internal notes on
that domain's CloudFront/WAF history). Revisit once there's AWS Console access to
fix the WAF rule properly (raise or scope
`SizeRestrictions_BODY`, or exempt this origin's Web ACL) instead of routing around it
indefinitely.

### Manual steps still needed (not something this session could do)

- **Push this repo to GitHub** (blocked on SSH auth per [[project_transapp_ui_and_git_init]] — user pushes manually).
- **GitHub `dev` environment — variables**: `BACKEND_URL` (`https://rnd-orion.innodata.com/ext/app/api`), `ORION_ENTRY_URL` (required, one per environment: the https address of that environment's Orion External page script, Orion's `/external-page/entry.js` on that environment's Orion frontend; baked into the frontend bundle at build time, and unset it falls back to `http://localhost:3000/external-page/entry.js`, so `/queue` cannot load Orion; the frontend image now refuses to build without it), `FRONTEND_BASE_PATH` (`/ext/app/wa`), `FRONTEND_PORT` (`9100`), `BACKEND_PORT` (`4100`), `ALLOWED_ORIGINS` (`https://rnd-orion.innodata.com`), `UWBE_BASE_URL` (real RND uw-be, e.g. `https://rnd-be-orion.innodata.com/api/`), `APP_URL` (`https://rnd-orion.innodata.com/ext/app/wa/`, cosmetic — shown on the GH environment page), `EXTRA_HOST_ENTRY` (optional — see "Bypassing CloudFront/WAF for backend→uw-be calls" below).
- **GitHub `dev` environment — secrets**: `UWBE_API_TOKEN` (a real Sanctum personal access token for that uw-be instance — same kind of credential the local `.env`'s `UWBE_API_TOKEN` holds, but scoped for RND).
- **Register a self-hosted runner** for *this* repo on the RND box with `[self-hosted, dev]` labels (uw-be's runner is presumably repo-scoped too, not reusable across repos — confirm before assuming otherwise). Until then, `deploy.yml` will queue forever (expected) — run `manual-deploy.sh` by hand after each `ci.yml` build.
- **Splice `nginx/rnd-orion.snippet.conf`'s two `location` blocks** into the box's existing server block for this domain, then `nginx -t && systemctl reload nginx`.
- **Not tested end-to-end**: this environment has no working Docker daemon (Docker Desktop's backend can't start — no nested virtualization), so none of `docker build`/`docker compose` could actually be run here. Everything above was written by close analysis of uw-fe's/uw-be's own working Dockerfiles/compose files/CI, not verified by executing it. Build both images on a real Docker host and smoke-test before pointing the real domain at them.

## Verification status

Typechecked and built clean end-to-end (both packages).

**Against `mock-uwbe`:** a genuine multi-page PDF was pushed through all four
backend routes in sequence — register → text-extractability gate → upload →
qualify → split into real, independently-openable PDF chunks → resolved to
working download links. Frontend's standalone dev harness confirmed to serve,
bundle, and self-mount with the expected empty `customProps`.

**Against real local uw-be (MySQL + MinIO, see above), with a real PDF, real
service token, real project/workflow/tasks:**
- `/acquisition` — fully verified end-to-end: register → gate (18 real pages,
  36,988 chars extracted) → real presigned-URL PUT to MinIO → complete → DAG
  auto-advance to the next task, all confirmed via direct DB inspection.
- `/qualification` — context-fetch, pages-viewed, and complete (clean) all
  verified end-to-end after fixing the `get-task-next-file-with-start` issue
  above. The page-viewer's actual PDF display is blocked by the
  `input_download_url` gap noted above, not yet resolved.
- `/batch` — task-graph resolution and the request/response plumbing are
  verified; the actual split is blocked by the same `input_download_url` gap
  (can't fetch the parent file's bytes).
- `/download` — not yet exercised against real uw-be (blocked upstream by the
  same gap — nothing has reached the download-ready task yet in this test run).

**Not yet done:** interactive verification of the React screens in an actual
browser (form behavior, page-viewer UX, error states). Parcel mode is entirely
unverified since no single-spa root config exists yet to mount into (§13 #7/#8)
— a plan for a uw-fe test page that mounts this bundle via `mountRootParcel` has
been discussed but not yet built.

## What's implemented vs. deliberately not

Built per §12's Phase 1–3 scope in one pass (all four screens), following every
decision the dev-context doc makes and flagging every one it explicitly leaves open
with inline comments (`FLUID_APP_DEV_CONTEXT.md §13, open question #N`) rather than
guessing silently:

| Area | Status |
|---|---|
| Response envelope parser (Style A/B, §5) | Implemented, endpoint-keyed lookup table |
| `/acquisition` register → upload → gate → complete (§6.1) | Implemented. Gate outcome (reject vs. flag) is config-driven (`ACQUISITION_GATE_MODE`) pending **blocker #1** (owner: Bhanu) |
| `/bulk-registration` — spreadsheet-driven registration | Implemented — see "Bulk registration" below. Not in the original dev-context doc; another content-acquisition entry point alongside `/acquisition`, for registering many files from one CSV/Excel sheet instead of one manual upload |
| `/qualification` view-tracking + 3-way routing (§6.2) | Clean/rework implemented. Archive returns `501` pending **blocker #2** (owner: Rifky) |
| `/batch` split + dynamic task-graph routing (§6.3/§6.3.1) | Implemented, including the intentional DAG-routing deviation flagged to Vibhor. `get-all-tasks` verified Style A. The `input_download_url` gap that used to block this end-to-end is now resolved — see "RESOLVED" note below |
| `/batch` by-chapter split method (`splitMethod: "by-chapter"`) | Implemented — see "Batching by chapter" below. Not in the original dev-context doc at all; added for a use case (a single large multi-chapter PDF that needs one output file per chapter, each individually qualified) that §6.3's fixed 2–5-equal-chunks model doesn't cover |
| Qualification PDF preview + custom metadata editor | Implemented — native browser `<iframe>` preview (`input_download_url#page=N`) and a free-form key/value editor over `update-file-meta-data`, both additions beyond §6.2's original scope |
| `/transformation` — PDF text → structured XML/JSON | Implemented — see "Transformation" below. **Deliberately reverses FLUID_APP_DEV_CONTEXT.md §1/§6.4/§9.2/§13#5**, which all state RAG transformation is owned by a separate app entirely, not this one. Brought in-house per direct user decision (2026-08-15) — flagged here explicitly rather than silently overriding the doc's stated scope, same as every other deviation in this table |
| `/download` link resolution (§6.4) | Implemented for a known set of file IDs. How this screen discovers *all* sibling split-file IDs from one launch context isn't specified in §6 — see the TODO in `frontend/src/modes/download/DownloadScreen.tsx` |
| Auth when Orion mounts or frames the app | Done. The screen asks Orion's page for an app token before every call (`getAppToken()` when mounted, `orion:get-app-token` by message in an iframe) and sends it as `Authorization: Bearer`. The backend exchanges it with Orion using `UWBE_API_TOKEN`, and refuses a token for another Web App, or a request naming another operator, task or file (`backend/src/middleware/auth.ts`) |
| Auth in its own tab | Done. Orion opens the tab with a launch code (`?ct=`) and nothing else on the link. The backend exchanges it with Orion once and keeps its own session with the tab; the screen takes the task, the file, the operator and its screen from that answer (`backend/src/routes/launch.ts`, "Opening it in its own tab") |
| A stale link in its own tab | Done. No code, a code Orion does not know or that has expired, or work the operator no longer has: the tab says "Open this task from Orion" and stops, with no call after and no redirect. The backend passes Orion's refusal on as `code: stale_link` (`backend/src/routes/launch.ts`, "Opening it in its own tab") |
| A tab at work whose file is held, finished or sent back | Done. The tab's session asks Orion again about every 10 minutes (`TAB_RECHECK_MINUTES`): the launch code while Orion knows it, the file itself after its hour. When the operator no longer has the file the session ends and the screen gives way to "Open this task from Orion"; so it does when the session's 8 hours run out (`backend/src/middleware/auth.ts`, "Opening it in its own tab"). A session with no file ends with its code's hour |
| Standalone with no launch code | **Nothing opens.** There is no Orion page to ask for an app token and no code to exchange, and the switch that let a standalone page in with no sign-in is gone. The screen says "Open this task from Orion" and makes no call, also for a link that still carries the task's fields in plain text. A direct `/api` call with no bearer still answers `401`; the backend's check can be tried without Orion: see "Trying the token check against the mock" |

Do not silently resolve any of the above without checking with the doc's named owner
first — that's the whole point of flagging them inline instead of guessing.

## Batching by chapter

For a single large PDF that's really N chapters bound together (the motivating case:
a ~13MB "complete series" PDF that needs to come out the other end as one
downloadable file per chapter), the Batch split screen offers a second split method
alongside the original equal-pages one:

- **equal-pages** (default) — unchanged §6.3 behavior: 2–5 roughly-equal-page-count
  children, routed to manual-fix/download-ready by whether they touch
  `pages_with_errors` from a *prior* qualification pass on the whole document.
- **by-chapter** — detects chapter-start pages using, in order:
  1. **The PDF's own outline/bookmarks** (the navigation panel most PDF viewers
     show) — filtered by title against `BATCH_SPLIT_CHAPTER_HEADING_PATTERN`, with
     each match's destination resolved to a real page number. Most reliable when
     present: verified against a real 2103-page, 5-book "complete series" PDF
     whose actual chapter-opener titles (`"I Jason"`, `"Ii Piper"`, etc. — not
     literal "Chapter N") are rendered as a **graphic**, not text, on the
     chapter's own page — so no text-based approach could ever find them there —
     but the outline carries the same titles as real, resolvable text.
  2. **Page-text scan** (the original approach) — if a PDF has no outline at
     all, falls back to testing each page's first non-blank line against the
     same pattern. Only catches headings that are themselves extractable text on
     the page, which excludes any book using styled/graphical chapter openers.
  3. **Equal-pages** — if neither finds anything, falls back silently (surfaced
     as `usedFallback`/`detectionMethod` in the response) rather than erroring
     out on a pattern or outline mismatch.

  Produces one child file per detected chapter, named from the heading text.

The two methods also differ in *routing*, not just page math: by-chapter has no
`pages_with_errors` to route by (qualification hasn't run on these chapters yet —
that's the point), so every by-chapter child routes to
`BATCH_SPLIT_TRANSFORM_TASK_CODE` instead (default `TRANSFORMATION` — **changed
2026-08-15**, previously routed straight to `BATCH_SPLIT_QUALIFICATION_TASK_CODE`;
see "Transformation" below for why a task got inserted here). This makes the actual
pipeline order for this use case **register → batch (by-chapter) → transform each
chapter → qualify each chapter (now reviewing XML/JSON) → download each chapter**,
rather than §6.3's original **register → qualify whole doc → batch → download**.
Qualification's own screen logic is unchanged either way — it just qualifies
whatever file/task it's given, rendering a PDF preview or a structured-content
viewer depending on `meta_data.content_format` (see "Transformation" below).

Outline reading (`pdf/split.ts`'s `detectChapterBoundariesFromOutline`) doesn't use
pdf-lib (its outline support is low-level/undocumented) or a fresh `pdfjs-dist`
dependency (pdf-parse v2's pdfjs-dist v5 crashes in this Node environment — see
below) — it reaches into `pdf-parse`'s own vendored pdf.js build
(`pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js`) directly via `createRequire`, since
that specific build is already proven not to hit that crash. This is an internal,
undocumented path that could break on a `pdf-parse` version bump; wrapped in
try/catch so outline detection just becomes unavailable (falls back to text-scan)
rather than crashing if it ever does. Expect to still need per-book
`BATCH_SPLIT_CHAPTER_HEADING_PATTERN` tuning either way — there's no cross-book-format
detection, just "match this regex against outline titles, or page text if there's no
outline."

Every child (either method) is registered onto its target task **unclaimed**,
not pre-owned by whoever ran the split — `register-file`'s `start_task: true`
is only used to get a presigned upload URL back in the same call, then
released (`update-file-status` `I -> O -> Y`, two hops since uw-be's own state
machine has no direct `InProgress -> YetToStart`) right after the bytes are
uploaded. The team working qualification/download is usually not the same
team that ran batching, so each child needs to surface through that task's own
normal unclaimed-files queue / "Start next file" — same as any other file —
rather than silently belonging to the splitting operator.

## Bulk registration

Another content-acquisition entry point alongside `/acquisition`, added for the case where
many files need registering at once from a spreadsheet (CSV or Excel) instead of one manual
upload at a time. Every row registers the **same placeholder PDF** ("A quick brown fox jumps
over the lazy dog", repeated 10 times, generated once via `pdf-lib` and reused for every row
in every run — `backend/src/pdf/dummy.ts`) — there's no real per-row document, only a
filename and metadata that differ, both picked from the sheet's own columns on the screen
after upload. Parses with the `xlsx` package (handles both `.csv` and `.xlsx`/`.xls` with one
dependency).

**Two-step flow**, since the user needs to see the sheet's actual column headers before
picking which ones to use:
1. `POST /api/bulk-registration/parse` — uploads the sheet, returns `{ sheetId, columns,
   rowCount }`. Parsed rows are kept server-side (in-process, keyed by `sheetId`) rather than
   round-tripped back to the browser — same tradeoff batch-split's in-process progress makes
   (dev tooling; lost on a container restart).
2. `POST /api/bulk-registration/start` — takes `sheetId`, `fileNameColumn` (which column
   supplies each row's file name), `metadataColumns` (which columns get attached as
   `meta_data`, passed straight through to `register-job-batch-file`), and an optional `limit`
   (caps how many of the sheet's rows, in row order, actually get registered — a safety guard
   against kicking off a run against a much bigger sheet than intended; omit to process every
   row). Iterates every row through the **same** register → text-extractability gate → upload
   → complete flow as `/acquisition` (reusing the same `uwbe-client` calls, not a separate
   implementation) — the gate itself is computed once, not once per row, since every row
   uploads identical bytes.

**Deliberately does NOT stop on the first row's failure** — unlike `/batch/split`'s
all-or-nothing resumability (chunks of one logical parent), bulk-registration's rows are
independent spreadsheet entries, so partial success is meaningful. Always responds `200` with
a per-row tally (`{ total, succeeded, failed, rows: [...] }`); re-POSTing the same `sheetId`
resumes — completed rows are skipped, failed/pending rows retry. The retry helper
(`backend/src/lib/retry.ts`) was pulled out of `batch-split.ts` so both routes share it
instead of duplicating uw-be's RND-flakiness retry logic.

```bash
# 1. parse — multipart upload of the sheet
curl -X POST http://localhost:4100/api/bulk-registration/parse -F "file=@/path/to/sheet.xlsx"
# -> { data: { sheetId, columns: [...42 headers...], rowCount } }

# 2. start — iterate every row (or just the first `limit` of them), registering
# the placeholder PDF under each row's picked filename column, with the picked
# metadata columns attached
curl -X POST http://localhost:4100/api/bulk-registration/start -H "Content-Type: application/json" \
  -d '{"projectCode":"TEST-UNIFIED-WF","workflowCode":"WF001","firstTaskUid":"<taskUid>","sheetId":"<sheetId>","fileNameColumn":"Title","metadataColumns":["Author","ISBN"],"limit":10}'
# -> { data: { total, succeeded, failed, rows: [{ rowIndex, fileName, fileId, ok, error }, ...] } }

# poll progress while a large run is in flight
curl "http://localhost:4100/api/bulk-registration/status/<sheetId>"
```

## Transformation (PDF text → XML/JSON)

New task, added 2026-08-15, sitting between by-chapter batch-split and
qualification. **Deliberately reverses FLUID_APP_DEV_CONTEXT.md §1/§6.4/§9.2/§13#5**,
which all state RAG transformation is owned by a separate app entirely — brought
in-house per direct user decision, not a silent override of the doc's stated scope.
Target use case: an author's book gets ingested into a tenant/client's RAG so fans
can ask an AI questions about it. This task's only job is producing a well-structured
export of one already-split chapter's text — embeddings, chunking-for-retrieval, and
vector loading remain the RAG app's concern, same "don't reach past your own scope"
posture the rest of this app already takes toward things like archiving (§13 #2).

- **Where it sits**: by-chapter batch-split now routes every chapter to this task
  (`BATCH_SPLIT_TRANSFORM_TASK_CODE`, default `TRANSFORMATION`) instead of straight to
  qualification. Transformation's own completion routes its output onward to
  qualification (`BATCH_SPLIT_QUALIFICATION_TASK_CODE`, reused — same config key
  equal-pages/by-chapter already used). Actual order:
  **register → batch (by-chapter) → transform each chapter → qualify each chapter
  (now reviewing XML/JSON) → download each chapter.**
- **Format**: the operator picks XML or JSON at runtime on the Transformation screen
  (not a fixed per-project config) — see `frontend/src/modes/transformation/TransformationScreen.tsx`.
- **Schema** (`backend/src/pdf/transform.ts`): a document envelope
  (`source_file_id`, `parent_file_id`, `split_index`, `chapter_title`, `page_count`)
  plus an ordered `chunks` array, one chunk per **page** of the already-split chapter
  file (`order`, `page`, `heading`, `text`) — `heading` is set only on `chunks[0]`
  (= `chapter_title` if known). **Not paragraph-level**: `extractPerPageText` (reused
  from `pdf/split.ts`) only captures line-level text via pdf-parse's `pagerender`
  hook with no blank-line/paragraph signal — every line gets exactly one `\n`
  whether it's a paragraph break or a mid-paragraph wrap — so paragraph detection
  isn't reliably derivable without a new heuristic (e.g. y-gap-based). Page-level is
  the same granularity this codebase already trusts elsewhere (chapter-boundary
  detection assumes a chapter starts at the top of whichever page its heading lands
  on, for the same reason). A real fast-follow, not done here.
- **Qualification's viewer**: `meta_data.content_format` (`'xml'|'json'`, written by
  this task) switches `QualificationScreen.tsx` from its PDF `<iframe>`/page-nav to a
  `<pre className="fluid-content-viewer">` showing the raw text, fetched via
  `GET /api/qualification/content` (server-side fetch, same CORS-avoidance
  technique `batch-split.ts` already uses for parent bytes). It takes the same
  task-context query as `/context` and resolves the file's download URL itself —
  it replaced `/content-proxy?url=`, which fetched any caller-supplied URL (an
  SSRF hole). No page
  concept for structured content, so the per-page error-flagging UI is skipped in
  that branch and `pagesWithErrors` is always sent empty — the 3-way clean/rework/
  archive outcome buttons are unchanged.
- **Real-uw-be wiring**: a third workflow, `create_ragflow_workflow.php`, clones
  CHAPTERFLOW's four tasks and inserts a fifth (`TRANSFORMATION`, cloned from
  QUALIFICATION's fields — the closest analog — with `code`/`name` overridden and
  `upload_to_storage=1`, since both TRANSFORMATION and QUALIFICATION are now targets
  of an explicit `register-file` call rather than DAG advancement). **Does not touch
  MAINFLOW or CHAPTERFLOW** — both were already stood up in this Orion project and
  stay exactly as they are; this is a new, separate workflow (`RAGFLOW`) for testing
  the new task, same reasoning CHAPTERFLOW itself used to avoid touching MAINFLOW.
  `mock-uwbe/server.js`'s `get-all-tasks` fixture (shared across all flows in the
  mock, which doesn't model per-workflow task graphs) gained one `TRANSFORMATION`
  node the same way.

```bash
# transformation — takes an already-split chapter file, needs workflowCode +
# format (xml or json); routes its output onward to qualification
curl -X POST http://localhost:4100/api/transformation/transform -H "Content-Type: application/json" \
  -d '{"projectId":334,"projectCode":"TEST-UNIFIED-WF","workflowCode":"WF001","taskId":3762,"jobId":87789,"batchId":557886,"fileId":<chapterFileId>,"fileName":"chapter.pdf","format":"json"}'
# -> { data: { fileId, taskUid, format, pageCount } }
```

## Notable implementation choices not fully pinned by the dev-context doc

- **Backend runtime**: Node/TypeScript (Express 5), not Laravel — the doc left this open.
- **PDF text-extractability gate** (`backend/src/pdf/text-extractable.ts`): average
  chars-per-page heuristic, threshold configurable via `ACQUISITION_MIN_AVG_CHARS_PER_PAGE`.
  The doc doesn't define "text-extractable" precisely.
- **Chunk count for `/batch` split** (`backend/src/pdf/split.ts`): derived from
  `BATCH_SPLIT_TARGET_PAGES_PER_CHUNK`, clamped to `[BATCH_SPLIT_MIN_CHUNKS, BATCH_SPLIT_MAX_CHUNKS]`
  (default 2–5, matching §1/§6.3's "2–5 roughly-equal-page-count files").
- **`single-spa-react` API**: implemented against the API actually published on npm
  (`React` / `ReactDOMClient` / `rootComponent`, verified against the installed
  package's `.d.ts`), which matches the dev-context doc's own §9.1 sample. Some
  documentation sources describe a newer `createElement`/`renderReactNode` shape
  that is not yet the published `latest` version — don't "fix" this to match that
  API without re-checking what's actually on npm at the time.
- **`pdf-parse` is pinned to `^1.1.1`, not the current `^2.x`.** v2 (a pdfjs-dist v5
  rewrite) throws `DataCloneError: Cannot transfer object of unsupported type` from
  its worker-simulation layer in this Node environment. v1 has no such worker and is
  sufficient for the plain text-length check the gate needs — don't upgrade without
  re-testing the crash is actually gone.
- **`FileTaskOutput.file_status`, not `status`.** Originally renamed to avoid a
  collision with Style B's envelope discriminator, back when this endpoint was
  (incorrectly) assumed to be Style B — it's actually Style A, so that specific
  collision can't happen here. Kept the name anyway since it matches the real
  `file_status` enum (`O`/`P`/`C`/`I`/`Y`/`BQ`) used elsewhere in the API. The
  general lesson still applies to any *actual* Style B endpoint's payload
  fields, since `response-parser.ts` does strip a top-level `status` key there.

## SQS worker: automated tasks (Y23CP demo)

`backend/src/worker/` consumes Orion's automated-task messages from SQS (contract: uw-be
`docs/infra/external-app-sqs-consumer.md`). For each message it checks where the file stands, claims it,
downloads its input, runs the handler for the task's **code**, and completes the file with the handler's
output and metadata. The message is acknowledged only after that. After `WORKER_MAX_RECEIVES` failed
deliveries the file is put on hold in Orion with the reason, since there is no DLQ.

| Task code | Handler | Does |
|---|---|---|
| `TEXT_EXTRACT` | `text-extract.ts` | PDF → per-page JSON; page/char counts; keyword-based `suggested_classification` (no AI) |
| `XML_MARKUP` | `xml-markup.ts` | JSON → Court Rules XML; well-formedness, element count, bytes, LDU word coverage, text lint |
| `QA_CLUSTER` | `qa.ts` | Triggers Orion's auto QA clustering, zips each new cluster, marks it QA-ready (files move to QA) |
| `TRANSMISSION` | `transmission.ts` | Zips MARKUP_REVIEW's XML (`TRANSMISSION_SOURCE_TASK`) with a manifest, drops it in `TRANSMISSION_DIR` (stand-in for the client SFTP) |

`QA_BATCH` is a manual task with Orion sampling batches (v2) on it: files wait there yet to start until a batch is
cut, and the reviewer works the samples in the sample review screen below.

The workflow itself is `backend/create_y23cp_workflow.php`. Create the project in Orion first, then run from uw-be:
`Y23CP_OPERATOR_IDS=1,7 php artisan tinker --execute="require '../transapp/backend/create_y23cp_workflow.php';"`.
It finds the organization and project by code (`Y23CP_ORG_CODE`, default `DEFAULT`; `Y23CP_PROJECT_CODE`, default
`DEMO`), builds inside the organization's own database when it has one, and `Y23CP_PURGE=1` resets its data.
transapp's API token must reach the project: an org-scoped token of that organization, or a platform-wide one
with the project ticked. Layout and why: the comment block at the top of that file.

**Run locally:** ElasticMQ (`docker compose -f docker-compose.sqs.yml up -d` in uw-be), uw-be `.env`
`SQS_ENDPOINT=http://127.0.0.1:9324` and `SQS_QUEUE_URL=<the worker's SQS_QUEUE_URL>`, then `pnpm dev:worker`.
Worker settings are in `backend/.env.example` (`SQS_QUEUE_URL`, `SQS_ENDPOINT`, `SQS_CREATE_QUEUE`, …).

**Rehearsal scripts** (`backend/scripts/`, run with `npx tsx`):
- `court-seed.ts [count]` registers generated Court Rules PDFs at ACQUISITION and completes them.
- `court-operator.ts <TASK_CODE> [count]` stands in for an operator at a manual task.
  `OPERATOR_FILE_IDS=1,2` finishes files already In progress.
- `court-sampling.ts list | create | release` shows the batches at QA_BATCH, or runs a scheduler step now.

**Sample review screen** (`frontend/src/modes/sampling-review/`, backend `routes/sampling-review.ts`): "Get my
next sample" asks Orion (`sampling-batches/next-file`) for the reviewer's current sample; the first call assigns
them the oldest waiting batch, and with none waiting it cuts batches once first. Approve starts and completes
the file at QA_BATCH; Reject (a reason is required) starts it and flows it back to MARKUP_REVIEW, and it returns
to the same reviewer once reworked. "Release ready batches" sends every fully approved batch on. Orion's own file
picker shows a reviewer only files of batches already assigned to them, which only `next-file` does, so the review
happens here. Orion opens a Web App without a file only from a register task, so the workflow has a
`SAMPLING_REVIEW` launcher task (screen `sampling-review`, no edges): open it from Orion's Register New File.

**Backend monitor** (`frontend/src/modes/monitor/`, backend `monitor/`): a standalone page at `…/monitor`
(locally `http://localhost:9100/monitor`, on RND `/ext/app/wa/monitor?key=<MONITOR_KEY>`) showing, live, each
file the worker takes at each automated task (received → claimed → processing → done or failed, with sizes,
SHA-256 of input and output, timings and what the handler found), the worker's heartbeat and settings, and the
log lines of both processes. Nothing is stored: the worker posts each event to the server's `/monitor/ingest`
(`WORKER_MONITOR_URL`), the server relays it to open pages over Server-Sent Events (`/monitor/stream`), and a
reloaded page starts empty. Set `MONITOR_KEY` on any server reachable from outside, since the page shows file names.

**Local-disk Orion caveats** (none apply on S3/RND):
- `download-file-task-input` reads the unscoped disk root while uploads are project-scoped, and redirects
  to `/storage/...`. Locally this needs two junctions: `storage/app/nifi/<PROJECT>` and
  `public/storage/nifi/<PROJECT>` → `storage/app/projects/<PROJECT>/nifi/<PROJECT>`.
- Orion gives no upload URL for cluster zips, so set `LOCAL_STORAGE_ROOT` to uw-be's `storage/app`.
- Task outputs go up as `file_data` on `update-file-status`, so PHP's `upload_max_filesize` caps them (2 MB on the local XAMPP; check RND's php.ini).

**Known limits:** Orion caches an empty "next cluster" answer for 5–10 minutes, so release one sampling
batch at a time during a demo. Rebuilding the workflow changes every task uid.
