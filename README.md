# TI

**TI (Troy Intelligence)** is a self-hosted personal AI API for asking questions about uploaded PDF documents. Answers are grounded exclusively in the user's documents using RAG and a local LLM running on a Synology NAS.

This repository is the backend. The frontend lives in the separate [`ti-web`](https://github.com/troyblank/ti-web) repository.

See [PLAN.md](./PLAN.md) for the full roadmap and architectural decisions.

## Global Requirements

* nvm
* Docker (for container builds / Synology deployment)

## Setup

1. run `nvm use`
2. run `yarn install`
3. copy `.env.example` to `.env` and adjust the variables below
4. run `yarn ollama` and leave it running. `yarn dev` talks to Ollama at `http://localhost:11434`, so the container has to be up first. The model also has to be pulled once — see [Local LLM](#local-llm-ollama).
5. run `yarn dev`

The API will be available at `http://localhost:3000`.

## Environment variables

| Variable | Required | Default | Description |
| -------- | -------- | ------- | ----------- |
| `PORT` | No | `3000` | Port the HTTP server listens on. |
| `HOST` | No | `0.0.0.0` | Interface to bind to. |
| `CORS_ORIGIN` | No | *(none)* | Comma-separated list of browser origins allowed to call the API, e.g. `http://localhost:5173`. Empty disallows all cross-origin browser requests. |
| `OLLAMA_URL` | No | `http://localhost:11434` | Base URL of the Ollama server. Inside Docker Compose this is set to `http://ollama:11434`. |
| `OLLAMA_PORT` | No | `11434` | Loopback port Docker Compose publishes Ollama on, so `yarn dev` on the host can reach it. Must match `OLLAMA_URL`. |
| `OLLAMA_MODEL` | No | `llama3.2:3b` | Ollama model used to answer questions. Must be pulled first — see [Local LLM](#local-llm-ollama). |
| `OLLAMA_EMBEDDING_MODEL` | No | `nomic-embed-text` | Ollama model that turns document text into vectors. Must be pulled before uploading a PDF — see [Local LLM](#local-llm-ollama). Changing it means re-uploading documents. |
| `OLLAMA_TIMEOUT_MS` | No | `240000` | How long a project chat waits for the model before returning `504`, and how long an upload waits for each batch of embeddings. Keep it under `300000`. |
| `DATA_DIR` | No | `data` | Directory projects and uploaded PDFs are stored in. Relative paths are resolved from the working directory. Inside Docker Compose this is set to `/app/data` (the mounted `./data` volume); this default is for `yarn dev`. |
| `MAX_PDF_BYTES` | No | `104857600` | Largest PDF an upload will accept, in bytes (100 MiB). |

## Commands

| Command     | Result                                                   |
| ----------- | -------------------------------------------------------- |
| yarn ollama | Starts the Ollama container. Required before `yarn dev`. |
| yarn dev    | Runs the API and restarts on file changes. Ollama must already be running. |
| yarn start  | Runs the API.                                            |
| yarn lint   | Checks repo for any lint or tsc issues.                  |
| yarn test   | Runs unit tests with coverage (100% threshold). Uses Jest's ESM mode. |
| yarn package | Builds `dist/ti-deploy.tar.gz` for deploying to the Synology. |

GitHub Actions ([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)) runs `yarn lint` and `yarn test` on every pull request and on pushes to `main`.

No build step is needed — Node 24 runs the TypeScript source directly via type stripping. Source files must therefore stick to [erasable syntax](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly) (no `enum`, no parameter properties, etc.), which `tsc` enforces.

## API

| Method | Path          | Description                               |
| ------ | ------------- | ----------------------------------------- |
| GET    | `/health`     | Liveness check. Returns `{ "status": "ok" }`. |
| GET    | `/api/health` | Same as above, under the `/api` prefix.   |
| POST   | `/api/projects` | Creates a project. Body `{ "name": "..." }`. Returns `201` and `{ id, name, createdAt }`. |
| GET    | `/api/projects` | Lists projects, oldest first. |
| GET    | `/api/projects/:projectId` | Returns that project as `{ id, name, createdAt }`. |
| GET    | `/api/projects/:projectId/documents` | Lists that project's PDFs, oldest upload first, each as `{ id, filename, size, pageCount, uploadedAt }`. |
| DELETE | `/api/projects/:projectId/documents/:documentId` | Deletes that PDF and everything stored with it (text, chunks, metadata). Returns `204` with no body. |
| POST   | `/api/projects/:projectId/documents` | Stores one PDF in that project and extracts its text. Multipart field `file`. Returns `201` and `{ id, filename, size, pageCount, uploadedAt }`. |
| POST   | `/api/projects/:projectId/chat` | Asks the local LLM inside that project. Body `{ "message": "..." }`, reply `{ "message": "<assistant text>" }`. |
| *any*  | `/api/conversations` | Placeholder — returns `501`. Conversation history lands in Phase 8. |

```sh
curl http://localhost:3000/api/projects \
  -H 'Content-Type: application/json' \
  -d '{"name":"Frosthaven"}'
```

```sh
curl http://localhost:3000/api/projects/<project-id>/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"Hello"}'
```

Errors are always JSON of the form `{ "error": "<HTTP status text>" }`:

* Unknown routes return `404`. A project id that is not a lowercase UUID, or a project that does not exist, is also `404`.
* A project `name` or chat `message` that is missing, not text, or blank returns `400`. A name over 255 characters, or a message over 4,000 characters, returns `413`.
* Project chat returns `504` if the model hasn't answered within `OLLAMA_TIMEOUT_MS`. If the client disconnects first, the Ollama request is cancelled.
* Deleting a document returns `404` when the project has no document with that id, including one that was already deleted. A document of another project is never found.
* A project upload returns `422` when the file has a PDF header but cannot be read (damaged, truncated, or password protected). It is not kept.
* A project upload returns `400` when the `file` field is missing, more than one file is sent, or any other form field is included; `413` when the PDF exceeds `MAX_PDF_BYTES`; and `415` when the file is not a PDF (checked from the first 1024 bytes, before the rest is written). A rejected or cancelled upload is not kept.
* Client errors raised by middleware (e.g. malformed JSON → `400`, oversized body → `413`) keep their status.
* Anything else, including a failure to reach Ollama, is logged and returned as a generic `500`.

## Projects and uploading a PDF

A project is one subject — for example one board game — with its own documents and chat. Create one first. The name is only a label; the id in the response is what later requests use.

```sh
curl http://localhost:3000/api/projects \
  -H 'Content-Type: application/json' \
  -d '{"name":"Frosthaven"}'
```

```json
{
  "id": "6c1e0a2b-4d5f-4a6b-8c7d-9e0f1a2b3c4d",
  "name": "Frosthaven",
  "createdAt": "2026-10-23T22:00:00.000Z"
}
```

Uploading stores a PDF in that project, reads its text page by page, and embeds it (see [Embeddings](#embeddings)). Chat does not use the text yet; answers grounded in the project's documents come later, with RAG.

The [`ti-web`](https://github.com/troyblank/ti-web) app does all of this from a browser: create a project, open it, upload PDFs, and see what is stored. The `curl` commands below do the same thing without it.

Leave the PDFs wherever they already are — Downloads, Documents, a shared folder. Do not copy them into the git repository. An upload copies one file into `data/`, which is git-ignored.

`yarn dev` writes that copy on the machine running the API, under this repository's `data/` directory. The API prints that path when it starts. Ollama has to be running, with the embedding model pulled, because an upload embeds the document's text. Restart `yarn dev` if it was already running from before projects existed.

The path after `@` is read by that process. In WSL, a PDF on the Windows side is under `/mnt/c/Users/...`, not a `C:\` path. `cd` to the folder and `pwd` prints the path curl wants.

```sh
curl -F "file=@/absolute/path/to/your.pdf" \
  http://localhost:3000/api/projects/<project-id>/documents
```

`file` is the form field name. `<project-id>` is the id returned when the project was created.

```json
{
  "id": "2f1c0e4a-7b3d-4e1a-9c2b-6d8e4f0a1b23",
  "filename": "your.pdf",
  "size": 1234567,
  "pageCount": 120,
  "uploadedAt": "2026-10-08T21:22:00.000Z"
}
```

The stored files are `data/projects/<project-id>/documents/<id>/original.pdf`, `metadata.json`, and `text.json` beside it. The original filename is saved in the metadata and is not used as a path. Uploading the same PDF again creates a new id; nothing is overwritten. PDFs uploaded before projects existed are still in `data/documents/` and are not moved; upload them again into a project.

### Extracted text

`text.json` holds the text of every page, numbered from 1 like a PDF viewer, so a page can be cited as-is:

```json
{
  "pages": [
    { "page": 1, "text": "Setup: place the board." },
    { "page": 2, "text": "" }
  ]
}
```

A page with no text layer (a scanned or image-only page) is read by OCR instead, described below. A page that has nothing to read even then is kept with empty text so later page numbers still match the PDF. To check an upload read well, open the file: `data/projects/<project-id>/documents/<id>/text.json`. Extraction happens during the upload, so a large PDF takes a little longer to respond. PDFs uploaded before text extraction existed have no `text.json`, and the document list shows them without a `pageCount`; upload them again to get text.

### OCR for scanned pages

Pages that already have a real amount of text are never OCR'd, so a normal PDF uploads exactly as fast as before. A page with almost none (under 20 letters and digits: a scan, or a picture with only a page number on it) is drawn to an image and read with [Tesseract](https://github.com/naptha/tesseract.js), and the words land in `text.json` like any other page's text. A scanned rulebook looks the same as a typed one to everything that reads `text.json` later.

* English only, for now.
* OCR runs on the machine, with no Internet. The language model ships in `node_modules`, so there is nothing to download or pull.
* Full-page artwork with no words is left empty instead of being filled with gibberish: OCR output Tesseract is not confident about is dropped.
* A very large page (a poster-size map) is read at a lower resolution so it cannot use all the memory.
* It is slow on a NAS CPU: expect a few seconds per scanned page, and the upload request waits for it. A 200-page scan can take several minutes, so give `curl` (or whatever calls the API) a long timeout; a proxy or tunnel in front of the API may cut off a request that long. Uploads are read one at a time, so a second scan queues behind the first. If the client disconnects, OCR stops.
* A single page that takes more than two minutes fails the upload.
* Reading is only as good as the scan. Skewed, low-resolution, or handwritten pages can come out garbled or empty; open `text.json` after uploading a scan and look.
* If OCR fails the upload is a `500` and nothing is stored. A PDF that cannot be read at all is still a `422`.

An upload is written to `data/incoming/<id>/` first and moved under the project only once it is complete, so an interrupted upload never looks like a stored document. Creating a project is staged the same way. The API clears `data/incoming/` when it starts.

The API checks that it can write to `DATA_DIR` when it starts, and exits with `Cannot write to DATA_DIR "…"` if it can't. If Docker created `data/` for you (e.g. a `docker compose up` before the folder existed), it is owned by root; take it back with `sudo chown -R "$(id -u):$(id -g)" data`.

Docker Compose stores uploads in the same `./data` folder, mounted at `/app/data`. On the Synology that folder is the `data` directory next to the compose file, and the container's `node` user (uid 1000) has to be able to write to it (see [Deploying to the Synology](#deploying-to-the-synology)). Create `data/` yourself before the first `docker compose up`: if Docker creates it, it is owned by root and the `ti` container exits at startup with the `Cannot write to DATA_DIR` message.

### Chunks

`chunks.json` holds the same text cut into pieces for embedding and search. Each chunk carries where it came from, so an answer can cite it:

```json
{
  "size": 1000,
  "overlap": 150,
  "chunks": [
    {
      "id": "<document-id>:0",
      "projectId": "<project-id>",
      "documentId": "<document-id>",
      "filename": "rules.pdf",
      "page": 1,
      "position": 0,
      "text": "Setup: place the board."
    }
  ]
}
```

A chunk is at most 1000 characters and never crosses a page, so `page` is always exact. Line breaks inside a paragraph are where the PDF wrapped its lines, so they are treated as spaces. A chunk ends at a paragraph break, sentence end or space, in that order of preference, and the last 150 characters are repeated at the start of the next chunk on the same page so a sentence cut at the edge is whole in one of them. `position` counts chunks from 0 across the whole document. `size` and `overlap` record the settings the chunks were made with, so documents split with older settings can be found if the defaults change. A page with no text makes no chunks. PDFs uploaded before chunking existed have no `chunks.json`; upload them again.

### Embeddings

`embeddings.json` holds one vector per chunk, made by a local Ollama model (`OLLAMA_EMBEDDING_MODEL`, default `nomic-embed-text`). The text never leaves the machine running Ollama. The file is compact JSON on one line, because the vectors are large and only read by the program:

```json
{"model":"nomic-embed-text","embeddings":[{"chunkId":"<document-id>:0","vector":[0.012,-0.034,0.051]}]}
```

(The real `vector` has 768 numbers for the default model.) Vectors are made during the upload, in batches of 32 chunks. `nomic-embed-text` is trained to expect a label in front of the text, so each chunk is embedded as `search_document: <text>`; a question must be embedded as `search_query: <question>` to be compared with them. Other models get the text unchanged. The model name is stored with the vectors because it decides both: vectors from different models cannot be compared, and the model says how the text was labeled. If you change `OLLAMA_EMBEDDING_MODEL`, upload the documents again.

Right after the PDF's text is read, and before any OCR, the upload embeds one word as a check. A missing model or an Ollama that is not running therefore fails in a moment instead of after minutes of OCR on a large scan. Whenever embedding fails (Ollama cannot be reached or times out, the model was never pulled, or it returns something unexpected) the upload is `503`, the reason is logged, and nothing is kept, so a stored document always has vectors. Pull the model and upload again. A client that disconnects mid-upload stops the work. A PDF with no text has an empty `embeddings` list. PDFs uploaded before embeddings existed have no `embeddings.json`; upload them again. The vector database (the next roadmap step) is what will search them.

### Deleting a PDF

```sh
curl -X DELETE http://localhost:3000/api/projects/<project-id>/documents/<document-id>
```

This removes `data/projects/<project-id>/documents/<document-id>/` whole: the PDF, `metadata.json`, `text.json`, `chunks.json` and `embeddings.json`. The folder is first moved into `data/incoming/` in one step and deleted from there, so a crash part-way never leaves a document in the list with files missing; anything left in `incoming/` is cleared at startup. Deleting cannot be undone. Once the vector index exists, deleting a document must remove its entries there too.

## Docker

Build and run locally (starts both `ti` and Ollama):

```sh
docker compose up --build
```

Or run just the API without compose:

```sh
docker build -t ti .
docker run --rm -p 3000:3000 -e CORS_ORIGIN=http://localhost:5173 -v "$PWD/data:/app/data" ti
```

Then:

```sh
curl http://localhost:3000/health
# {"status":"ok"}
```

## Local LLM (Ollama)

TI's AI is a local LLM served by [Ollama](https://ollama.com), which `docker-compose.yml` runs as the `ollama` service alongside `ti`. No external AI API is involved: once a model has been downloaded, Ollama works with no Internet access at all.

* Ollama is **not** published on the network. Compose binds it to `127.0.0.1:11434` on the Docker host only, so `ti` (over the compose network as `http://ollama:11434`) and the host itself can reach it, but nothing else can.
* Downloaded models are stored in `./ollama` (git-ignored), kept separate from `ti`'s `./data`, so they survive container rebuilds.
* The model is chosen with `OLLAMA_MODEL`. The default, `llama3.2:3b` (~2GB), is the practical sweet spot for CPU-only hardware with 8–16GB of RAM. Models larger than 7B are not realistic on a NAS.

### Pulling the model

A model has to be downloaded once before it can be used. This is the only step that needs Internet access:

```sh
yarn ollama
docker compose exec ollama ollama pull llama3.2:3b
```

Use the same name you set in `OLLAMA_MODEL`. Uploads also need the embedding model (about 270MB), so pull that too:

```sh
docker compose exec ollama ollama pull nomic-embed-text
```

Use the name you set in `OLLAMA_EMBEDDING_MODEL`. `docker compose exec ollama ollama list` shows what is installed.

### Verifying the model answers questions

Chat with it directly through the Ollama CLI inside the container:

```sh
docker compose exec ollama ollama run llama3.2:3b "In one sentence, what is a NAS?"
```

Or call Ollama's HTTP API from the host to check the model directly. TI does not use this endpoint; project chat calls Ollama's `/api/chat` instead:

```sh
curl http://localhost:11434/api/generate -d '{
  "model": "llama3.2:3b",
  "prompt": "In one sentence, what is a NAS?",
  "stream": false
}'
```

The response JSON includes the answer in `"response"`. Expect a few tokens per second on a CPU-only NAS; the first request after a restart is slower while the model loads into memory.

### Running `ti` on the host with Ollama in Docker

`yarn dev` runs the API outside Docker. The default `OLLAMA_URL=http://localhost:11434` in `.env` points it at the loopback port compose publishes, so start Ollama first with `yarn ollama` and leave that container running. Then project chat can reach the model. The first reply after a restart is slower while the model loads into memory.

## Deploying to the Synology

TI runs on the NAS through **Container Manager** (DSM 7.2+, installed from Package Center). The NAS builds the image itself from a small deploy bundle, so it needs neither git nor the full repo.

Ollama runs CPU-only on the NAS, so the hardware matters. The Ollama image supports both x86-64 and arm64, but most ARM-based Synology units have too little RAM and too slow a CPU to be usable, so in practice you want an x86 (Intel/AMD) model with at least 8GB of RAM for a 3B model (`llama3.2:3b` needs roughly 6GB free while answering). Expect a few tokens per second.

### First deploy

1. On your machine, run `yarn lint && yarn test && yarn package`. This creates `dist/ti-deploy.tar.gz` containing only what Docker needs (`Dockerfile`, `docker-compose.yml`, `package.json`, `yarn.lock`, `src/` without tests, `.env.example`).
2. In **File Station**, create `docker/ti` (i.e. `/volume1/docker/ti`), upload the bundle there, then right-click it → **Extract** → *Extract here*. Delete the `.tar.gz` afterwards.
3. Create the `.env` file in that folder from `.env.example` (e.g. copy it on your machine, edit it, and upload it as `.env`). Set `CORS_ORIGIN` to the origin the browser loads `ti-web` from — e.g. `http://localhost:5173` when running `ti-web`'s dev server on your laptop, even though the API itself is on the NAS. Set `OLLAMA_MODEL` or `OLLAMA_EMBEDDING_MODEL` if you want something other than the defaults. Compose reads `PORT`, `CORS_ORIGIN`, `OLLAMA_PORT`, `OLLAMA_MODEL`, `OLLAMA_EMBEDDING_MODEL` and `OLLAMA_TIMEOUT_MS` from this file.
4. Create a `data` folder in that same directory. Projects and uploaded PDFs are written there (`data/projects/<project-id>/`). The `ti` container runs as the `node` user (uid 1000), so it must be able to write to that folder. Via SSH: `sudo chown 1000:1000 /volume1/docker/ti/data`; or in File Station → `data` → Properties → Permission, grant *Everyone* read/write. Ollama creates its own `ollama` folder next to it for its models.
5. **Container Manager → Project → Create**: name `ti`, path `/volume1/docker/ti`, source *Use existing docker-compose.yml*. Finish — it pulls the Ollama image, builds the `ti` image and starts both containers.
6. Download the model (the only step that needs Internet from the NAS). In **Container Manager → Container → `ollama` → Details → Terminal**, click *Create* to open a `bash` shell and run `ollama pull llama3.2:3b` (or whatever `OLLAMA_MODEL` is). Via SSH instead: `sudo docker exec ollama ollama pull llama3.2:3b`. The download is ~2GB and lands in `ollama/`. Pull the embedding model the same way (`ollama pull nomic-embed-text`, ~270MB); uploads fail until it is there.
7. In the same terminal, verify the model answers: `ollama run llama3.2:3b "In one sentence, what is a NAS?"`. The first answer takes a while as the model loads.
8. From your machine, check `curl http://<nas-ip>:3000/health` returns `{"status":"ok"}`. Container Manager should show both containers as *healthy*. If the request hangs, allow port 3000 from your LAN under Control Panel → Security → Firewall. Ollama's port 11434 is bound to the NAS's loopback only and must **not** be opened.

### Updating

1. Run `yarn lint && yarn test && yarn package` again.
2. In File Station, delete the old `src` folder in `docker/ti` (so files removed from the repo don't linger), upload the new bundle and extract it, choosing to overwrite existing files. `.env`, `data/` and `ollama/` (the downloaded models) are not in the bundle, so they are left untouched.
3. **Container Manager → Project → `ti` → Action → Build** to rebuild the image and restart the containers. Ollama keeps its models, so there is nothing to re-download.

### Remote access

For now TI is only reachable on the local network. It must not be exposed to the Internet until authentication exists (Phase 6); remote access via a secure tunnel is Phase 7.

## Project structure

```text
src/
  serve.ts          # entrypoint: loads env, starts the HTTP server
  app.ts            # builds the Express app (middleware, routers, 404/500 handlers)
  config.ts         # environment-based configuration
  middleware/
    errors.ts       # JSON 404 / 501 / error handlers
  api/
    index.ts        # /api router — mounts feature routers
    health/         # GET /api/health
    projects/       # create, list and read projects; mounts a project's documents and chat
    documents/      # stores an uploaded PDF inside a project, extracts its page text, and lists a project's PDFs
    chat/           # asks the local LLM inside a project
    conversations/  # placeholder (501)
  utils/            # small shared helpers (e.g. isRecord)
  testing/          # test-only helpers (builds small PDFs); not deployed
```

To add a feature, create `src/api/<feature>/index.ts` exporting a `Router`, then mount it in `src/api/index.ts`.
