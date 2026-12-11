# TI — Development Plan

## Project

**TI (Troy Intelligence)** is a self-hosted personal AI application for asking questions about uploaded PDF documents.

The goal is to provide a ChatGPT-like experience where the AI's answers are grounded exclusively in the user's uploaded documents.

The AI and document data should remain on privately controlled infrastructure whenever practical.

---

# Core Goals

* Run the AI locally on a Synology NAS.
* Allow users to upload PDF documents.
* Organize documents into projects (e.g. one per board game), each with its own chat.
* Ask natural-language questions about a project's documents.
* Use RAG rather than training a model on the documents.
* Return useful source/page citations.
* Do not require Internet access for the AI itself.
* Make the web interface accessible remotely.
* Use Amazon Cognito for authentication.
* Keep the architecture simple enough for a personal project.
* Avoid recurring AI costs where practical.

---

# Repositories

## `ti`

Private/backend AI system.

Responsibilities:

* HTTP API
* PDF ingestion
* PDF text extraction
* OCR
* Document chunking
* Embeddings
* Vector search
* RAG
* Local LLM integration
* Document storage
* Conversation handling
* Authentication/authorization validation

The `ti` application will be deployed using Docker on the Synology NAS.

## `ti-web`

Separate frontend application.

Responsibilities:

* User interface
* Authentication
* Project list
* PDF upload UI
* Document library
* Chat interface
* Conversation history
* Displaying answers and citations

`ti-web` communicates with the `ti` API.

---

# High-Level Architecture

```text
User
 │
 │ HTTPS
 ▼
ti-web
 │
 │ authenticated API requests
 ▼
Secure tunnel
 │
 ▼
Synology
 │
 └── ti
      ├── API
      ├── PDF processing
      ├── Embeddings
      ├── RAG
      ├── Vector search (in-process, no database)
      └── Local LLM
```

The exact tunnel and deployment configuration will be decided later.

---

# AI Knowledge Boundary

TI should answer questions using information from the user's uploaded documents.

If the answer cannot be found in the available documents, TI should clearly state that the information could not be found.

The AI should not browse the Internet.

The local AI environment should ideally have no Internet access.

---

# Development Philosophy

Build TI incrementally.

Each development step should produce a working system.

Do not implement multiple major subsystems simultaneously unless there is a good reason.

Prefer simple solutions over unnecessary infrastructure.

Avoid prematurely selecting technologies that have not yet been proven necessary.

When an architectural decision is made, document it here.

---

# Decisions

## Phase 1

* **Runtime:** Node 24 running TypeScript directly via native type stripping — no build step. Source must use erasable syntax only (enforced by `tsc` with `erasableSyntaxOnly`).
* **HTTP framework (`ti`):** Express 5. Widely known, minimal, sufficient for a personal project.
* **Routing layout (`ti`):** feature routers live in `src/api/<feature>/` and are mounted under `/api` by `src/api/index.ts`. `GET /health` is additionally exposed at the root for Docker health checks and the Phase 1 success criteria.
* **Configuration:** environment variables loaded with `dotenv`, parsed and validated in `src/config.ts` (`PORT`, `HOST`, `CORS_ORIGIN`).
* **CORS:** `ti` only allows browser origins listed in `CORS_ORIGIN`; `ti-web`'s origin must be added there.
* **Docker:** `node:24-alpine` image running as the non-root `node` user, with a `/health` `HEALTHCHECK`. `docker-compose.yml` mounts `./data` for future PDF/index storage (git-ignored).
* **Frontend (`ti-web`):** Vite + React 19 + TypeScript. API base URL comes from `VITE_TI_API_URL` (default `http://localhost:3000`). No data-fetching or UI libraries yet — add them when a feature needs them.
* **API structure (`ti`):** feature routers are mounted under `/api`. `conversations` stays a `501` placeholder until its roadmap step. `documents` was the same until Phase 3. Shared HTTP middleware lives in `src/middleware/`.
* **Error responses:** every error is JSON `{ "error": "<HTTP status text>" }`. Client (4xx) errors raised by middleware keep their status; everything else is logged and returned as a generic `500` so internals never leak.
* **Testing:** `ti` uses Jest + supertest; `ti-web` uses Vitest + React Testing Library (Vitest handles `import.meta.env` natively under Vite). Both enforce 100% coverage.

## Phase 2

* **LLM runtime:** Ollama, run as an `ollama` service in `docker-compose.yml` next to `ti` (one Container Manager project on the Synology). CPU-only; no external AI API. Once a model is pulled it needs no Internet.
* **Model:** configurable via `OLLAMA_MODEL`, defaulting to `llama3.2:3b` — the practical ceiling for a CPU-only NAS with 8–16GB RAM. Models are pulled manually once (`ollama pull`) and persisted in `./ollama` (a sibling of `./data`, so `ti` never sees them) so rebuilds don't re-download them.
* **Network exposure:** Ollama is reachable by `ti` over the compose network (`http://ollama:11434`) and published on the Docker host's loopback only (`127.0.0.1:11434`) for verification and `yarn dev`. It is never exposed to the LAN or Internet; only `ti` talks to it.
* **Configuration:** `ti` reads `OLLAMA_URL` and `OLLAMA_MODEL` in `src/config.ts` (validated like the other variables) so the Chat API can be built on them without further plumbing.
* **Chat API:** `POST /api/projects/:projectId/chat` accepts `{ "message": "<text>" }` and returns `{ "message": "<assistant reply>" }`. It calls Ollama's `/api/chat` with `stream: false`, using `OLLAMA_URL` and `OLLAMA_MODEL`. There is no system prompt and no document context yet. A missing, non-string, or blank `message` is `400`; one over 4,000 characters (`MAX_MESSAGE_LENGTH`, about 1,000 tokens) is `413`, so prompts are never silently truncated by the model's context window. The Ollama request is cancelled if the client disconnects, and after `OLLAMA_TIMEOUT_MS` (default 240s, under Node fetch's own 300s limit) it is cancelled and the client receives `504`. If Ollama cannot be reached, returns an error status (its reason is logged), or returns an unexpected payload, the failure is logged and the client receives a generic `500`. An unknown project is `404` and Ollama is not called. This route was `POST /api/chat` until projects were added.

## Phase 3

* **Document storage:** Each upload is a directory `projects/<projectId>/documents/<documentId>/` inside `DATA_DIR` (default `./data`, git-ignored). Docker sets `DATA_DIR=/app/data`, which `docker-compose.yml` mounts from `./data` — on the Synology that folder sits next to the compose file. Uploads are written to `incoming/<uuid>/` and renamed into the project only after the metadata is saved, so an interrupted upload never appears as a document; `incoming/` is cleared at startup. At startup the API also checks that `DATA_DIR` is writable and exits with a clear message if it is not (a Docker-created `./data` is root-owned). The PDF is stored as `original.pdf`. The caller's filename is metadata only and is never used as a filesystem path, so an upload cannot choose where the bytes land. Nothing under `data/` is committed.
* **Metadata:** `metadata.json` beside the PDF holds `id`, `filename` (the base name, at most 255 characters), `size`, and `uploadedAt`. It stores no absolute path, so the same folder can move between a laptop and the NAS. Uploading the same file again creates a new id.
* **Upload API:** `POST /api/projects/:projectId/documents` takes `multipart/form-data` with one field, `file`. Success is `201` and that metadata. A missing file, a file sent under another field name, more than one file, or any extra form field is `400` (extra fields are refused so a request cannot buffer unbounded text in memory). A body over `MAX_PDF_BYTES` (default 100 MiB) is `413`. A file whose first 1024 bytes do not contain the `%PDF-` marker is `415`; this is checked while streaming, before the rest is written. Filenames are read as UTF-8, and any client-sent directory is dropped. A client that disconnects mid-upload is cleaned up without being logged as an error. This step only stores the PDF. Chat does not read documents yet. The route was `POST /api/documents` until projects were added.
* **Local uploads:** `yarn dev` writes into `./data` on the machine running the API. Ollama does not need to be running. Create a project, then upload with `curl -F "file=@/absolute/path/to/file.pdf" http://localhost:3000/api/projects/<project-id>/documents`. The PDF stays wherever it already lives; the path after `@` only has to be readable by that process. Do not put PDFs in the git repo.
* **Projects:** A project is one subject (for example one board game). Its id is a lowercase UUID; the display name is metadata only and is never a path. `POST /api/projects` with `{ "name": "<text>" }` creates one and returns `201` and `{ id, name, createdAt }`. A missing, non-string, or blank name is `400`; a name over 255 characters (`MAX_PROJECT_NAME_LENGTH`) is `413`. Names are trimmed. Two projects may share a name. `GET /api/projects` returns every project as that same object, oldest first, breaking ties by id. `project.json` is written under `incoming/` and renamed into `data/projects/<id>/`, same as a document, so a crash never lists a half-written project. A project id in a URL that is not a lowercase UUID is `404`.
* **Project documents:** Every document belongs to exactly one project. The PDF and `metadata.json` land in `data/projects/<projectId>/documents/<documentId>/`. The document metadata does not repeat the project id; the directory is the association. An unknown project is `404` and nothing is written. Uploads made before projects existed are left in `data/documents/` and are not migrated; upload them again into a project.
* **Text extraction:** Text is read when a PDF is uploaded, in the same request, using [`unpdf`](https://github.com/unjs/unpdf) (pdf.js packaged for Node; pure JavaScript, so the Alpine image needs nothing extra). The result is `text.json` beside `original.pdf`: `{ "pages": [{ "page": 1, "text": "..." }, ...] }`. Pages are numbered from 1 as a PDF viewer shows them, so they can be cited as-is. A page with no text layer (a scan) is kept with `"text": ""` so numbering never shifts; the OCR step finds those pages by their empty text. `metadata.json` and the upload response gain `pageCount`. A file that has the `%PDF-` marker but cannot be read (damaged, truncated, password protected) is `422` and nothing is kept, so a stored document always has text. Documents uploaded before this step have no `text.json` and are not migrated; upload them again. Extraction runs inside the upload request and holds the PDF in memory, which is fine for rulebooks; move it to a background job only if large scans make uploads too slow.
* **OCR:** Runs inside the upload request, straight after text extraction, using [`tesseract.js`](https://github.com/naptha/tesseract.js) (Tesseract compiled to WebAssembly). Text extraction is enough for any page with a real amount of text, so OCR runs only on pages with fewer than 20 letters and digits: empty scans and also a picture with just a page number or footer laid over it. A PDF whose pages all have text never starts OCR and pays nothing. Each such page is drawn to a 300 DPI image with unpdf's `renderPageAsImage` (which needs `@napi-rs/canvas`, a prebuilt native module with musl builds for the Alpine image) and read one page at a time by a single worker, which is closed when the upload finishes. A page larger than 25 megapixels at 300 DPI (a poster-size map) is drawn smaller so it fits; unbounded, a 36x48 inch page needed about 2GB and made Tesseract fail without an error. The result goes into the same `text.json` shape (`{ page, text }`, numbered from 1); nothing records which pages came from OCR. OCR text replaces a page's text only when it has more letters and digits than the text layer did, and only when Tesseract's page confidence is at least 60: text scores 85-95 and artwork with no words scores 0-35 yet still yields gibberish, which is dropped, leaving the page as it was (usually `""`). A blank page therefore stays `"text": ""` and numbering never shifts. English only. The model is the `@tesseract.js-data/eng` npm package (the `4.0.0_best_int` weights, about 3MB) loaded from `node_modules`, so OCR never reaches the Internet, and caching is off so nothing is written to the working directory. OCR saturates the CPU, so uploads wait their turn: one document is read at a time, in arrival order. A page that takes over two minutes (`OcrTimeoutError`) fails the upload, and if the client disconnects while OCR runs it stops and nothing is stored or logged. If OCR itself fails (out of memory, a page that cannot be drawn, a timeout) the upload is a generic `500` and nothing is kept, the same as any failure after the file is accepted; a page pdf.js cannot read is `422`. OCR on a CPU-only NAS takes a few seconds per page, so a large scan makes the upload request slow (a tunnel with a shorter timeout, such as Cloudflare's 100 seconds, will cut the response off while the upload carries on). Documents uploaded before this step keep whatever text they had and are not re-read; upload them again to OCR them. Moving extraction and OCR to a background job, with a status the document list can show, is the next change to make if large scans prove too slow.
* **Test runner:** `unpdf` is ESM-only, so `yarn test` runs Jest in its native ESM mode (`--experimental-vm-modules`) and the Jest TypeScript settings use `moduleResolution: bundler`. Tests build their own small PDFs with `src/testing/buildPdf.ts` (text pages) and `src/testing/buildScannedPdf.ts` (pages that are only pictures of text, for OCR); `src/testing` is left out of the deploy bundle.
* **Reading back:** `GET /api/projects/:projectId` returns one project and `GET /api/projects/:projectId/documents` lists its PDFs as the same `metadata.json` objects the upload returns (`id`, `filename`, `size`, `pageCount`, `uploadedAt`; a document uploaded before text extraction existed has no `pageCount`), oldest upload first, breaking ties by id. The list never includes page text. Folders in `documents/` whose names are not generated ids (such as the NAS's `@eaDir`) are skipped; a document whose `metadata.json` is missing or invalid is a generic `500`, as for projects. An unknown or malformed project id is `404`. These exist so `ti-web` can show a project's name and what has been uploaded.
* **Project chat:** Questions are asked inside a project, so there is no chat route outside one. The model still receives no document text. Binding the route to a project is the boundary this step puts in place. Grounding the answer in that project's documents arrives with RAG (step 13). Until then a project chat behaves like the earlier chat endpoint.

## Phase 4

* **Embeddings:** Each chunk is embedded when a PDF is uploaded, in the same request, straight after chunking, by Ollama's `/api/embed` — the same local server that runs the chat model, so no document text leaves the machine and no new service is added. The model is `OLLAMA_EMBEDDING_MODEL`, default `nomic-embed-text` (about 270MB, 768 dimensions, runs on a CPU-only NAS). It is pulled once with `ollama pull`, like the chat model. Chunks are sent in batches of 32, each batch bounded by `OLLAMA_TIMEOUT_MS`, and the work stops if the client disconnects. `nomic-embed-text` is trained with task labels, so documents are embedded as `search_document: <text>` and the RAG step must embed a question as `search_query: <question>` (`EmbedTexts` takes a `'document' | 'query'` kind for this); other models get the text unchanged. The label follows from the model name, which is stored with the vectors, so changing `OLLAMA_EMBEDDING_MODEL` means re-uploading documents. The result is `embeddings.json` beside `chunks.json`, written as compact one-line JSON (768 numbers per chunk on their own indented lines would roughly double it): `{ "model": "<name>", "embeddings": [{ "chunkId": "<documentId>:<position>", "vector": [...] }] }`. A PDF with no text stores an empty list. Because OCR can take minutes and a missing model is the likeliest setup mistake, the upload embeds a one-word probe right after text extraction and before OCR, so that failure costs a moment instead of a finished OCR run. Any embedding failure (Ollama unreachable or timed out, model missing, unusable response) is `503` with the reason logged, and nothing is kept, so a stored document always has vectors. **Uploads therefore now need Ollama running with the embedding model pulled**; before this they did not. The vectors live in a plain file for now: the vector database step decides where they are searched from, and may load them from here. Documents uploaded before this step have no `embeddings.json` and are not migrated.

* **Vector search:** `createSearchChunks` in `src/api/documents/search.ts` returns `SearchChunks`: `(projectId, vector, limit)` gives the `limit` chunks of that project closest in meaning to a question vector, best first, each as `{ chunk, score }`. The chunk is the stored one (`filename`, `page`, `text`, ...), so citations come from real retrieved chunks. Search is exact cosine similarity, brute force, over one project's documents only; no vector database is used (see Phase 4, step 12). Each stored vector is scaled to length 1 when its document is loaded, and the question is scaled once per search, so scoring a chunk is a dot product. Documents never change once stored, so each is read from disk once and kept in memory (a `Float32Array` per document, about 3KB per 768-number chunk). There is nothing to invalidate: every search lists the project's documents first, starts loading the ones it has not seen and drops the ones that are gone. The load itself is what is kept, so searches that arrive together share one read. A document is left out of search, and logged once with `console.warn`, when it has no `embeddings.json` (uploaded before embeddings existed) or its vectors came from a different model than `OLLAMA_EMBEDDING_MODEL`; upload it again to include it. `name` and `name:latest` count as the same model, as they do for Ollama, but any other tag does not. A PDF with no text has no chunks to return. A damaged file, or a question vector whose size differs from the stored ones, throws instead of returning partial results, because an answer built from only some of the documents can wrongly say something is not in them. The documents that did load stay cached and the damaged one is read again on the next search, so fixing the file is enough. The question must be embedded as a `'query'` with the configured model before calling it. Nothing calls it yet: RAG chat (step 13) is its first caller.

---

# Development Roadmap

## Phase 1 — Application Foundation

### 1. Basic API ✅

Create the initial Dockerized API.

Requirements:

* Docker support
* HTTP server
* `GET /health`
* Environment-based configuration
* `.env.example`
* `.gitignore`
* Basic README

Success criteria:

```text
GET /health

→ HTTP 200

{
  "status": "ok"
}
```

---

### 2. API Structure ✅

Establish a clean structure for future API functionality.

Potential areas:

```text
/api
  /health
  /documents
  /chat
  /conversations
```

Do not implement unnecessary functionality yet.

---

### 3. Connect `ti-web` ✅

Create the initial communication between:

```text
ti-web → ti
```

The frontend should be able to call `/health` and display the result.

---

# Phase 2 — Local AI

### 4. Add Ollama ✅

Run Ollama locally through Docker or the appropriate Synology configuration.

Goals:

* Run a local LLM.
* Verify that the model can answer basic questions.
* Ensure the model does not require an external AI API.

---

### 5. Create Chat API ✅

Add an endpoint similar to:

```text
POST /chat
```

Example:

```json
{
  "message": "Hello"
}
```

Return the local LLM's response.

At this stage, there is no PDF/RAG functionality yet.

---

# Phase 3 — PDF Processing

### 6. PDF Upload ✅

Add:

```text
POST /documents
```

Allow PDF files to be uploaded to TI.

Requirements:

* Store PDFs on the Synology.
* Generate a document ID.
* Store basic metadata.
* Do not store PDFs in Git.

---

### 7. Projects ✅

Group documents into projects. A project is one subject — for example, one board game — with its own rulebooks, FAQs, and chat.

Questions asked in a project must only be answered from that project's documents.

Proposed shape (finalize as a Decision when implemented):

```text
POST /api/projects                        create a project
GET  /api/projects                        list projects
POST /api/projects/:projectId/documents   upload a PDF into a project (replaces POST /api/documents)
POST /api/projects/:projectId/chat        ask a question within a project (replaces POST /api/chat)
```

Storage:

```text
data/projects/<projectId>/project.json
data/projects/<projectId>/documents/<documentId>/original.pdf
data/projects/<projectId>/documents/<documentId>/metadata.json
```

Requirements:

* Generate a project ID; the project's display name is metadata only, never a path.
* Every document belongs to exactly one project.
* Uploading to a project that does not exist is `404`.
* Documents uploaded before this step are not migrated; re-upload them into a project.

---

### 8. PDF Text Extraction ✅

Extract text from uploaded PDFs.

The system should preserve page boundaries so citations can eventually identify the page containing the relevant information.

Done at upload time; see the Phase 3 Decisions for the stored shape.

---

### 9. OCR ✅

Add OCR support for PDFs that contain scanned/image-based pages.

The system should determine whether normal text extraction is sufficient before performing OCR when practical.

Done at upload time, right after text extraction; see the Phase 3 Decisions for how.

---

# Phase 4 — RAG

### 10. Document Chunking ✅

Split extracted document text into chunks appropriate for embedding and retrieval.

Chunks should retain metadata such as:

* Project ID
* Document ID
* Filename
* Page number
* Chunk position

---

### 11. Embeddings ✅

Use a local embedding model.

The embedding model should run locally rather than sending document content to an external service.

Done at upload time, right after chunking; see the Phase 4 Decisions for how.

---

### 12. Vector Database ✅

Decision: **no vector database.** Search is exact cosine similarity, computed in the API process over the vectors already stored in `embeddings.json`.

TI is a home deployment holding about four projects with a few PDFs each, which is a few thousand chunks. Comparing a question with every one of them takes milliseconds, so a database's approximate indexes would add nothing. Qdrant or PostgreSQL/pgvector would also be another service to run, back up and upgrade on the NAS, against the "simplicity and low maintenance" goal.

Revisit when the first search after a restart becomes slow or the vectors strain the NAS's memory, which is likelier than the search itself: every project's `embeddings.json` is parsed into memory once per restart, and at around 100,000 chunks that is several hundred MB of JSON. Also revisit if TI gains many concurrent users or needs metadata filtering or hybrid keyword search. A binary vector file would be the first, cheapest fix. If that is not enough, the next step would be SQLite with `sqlite-vec`, which adds no service. Only `createSearchChunks` would change, because RAG calls it through the `SearchChunks` type.

---

### 13. RAG Chat

Update the project chat endpoint so that questions:

1. Generate a query embedding.
2. Search only the current project's documents.
3. Retrieve relevant chunks.
4. Provide those chunks to the local LLM.
5. Generate an answer.
6. Return source information.

Target flow:

```text
Question
   ↓
Embedding
   ↓
Vector search
   ↓
Relevant PDF chunks
   ↓
Local LLM
   ↓
Answer + Sources
```

---

# Phase 5 — Citations

Answers should identify the documents and pages used to generate the answer.

Example:

```text
Answer:

A character becomes exhausted when...

Sources:

- Frosthaven Rulebook — page 42
- Frosthaven FAQ — page 7
```

Citations should be generated from actual retrieved document chunks rather than invented by the LLM.

---

# Phase 6 — Authentication

Integrate Amazon Cognito.

Goals:

* Login
* Logout
* JWT/access-token handling
* Backend token validation
* User identity

Projects should be associated with the authenticated user. Documents belong to a project, so they inherit its owner.

The backend must enforce project and document ownership.

---

# Phase 7 — Remote Access

Deploy `ti-web` so it can be accessed remotely.

Connect:

```text
Internet
   ↓
ti-web
   ↓
Secure tunnel
   ↓
Synology
   ↓
ti
```

The `ti` API should not be directly exposed to the public Internet.

Potential tunnel technology:

* Cloudflare Tunnel

Final implementation TBD.

---

# Phase 8 — Application Features

Potential future features:

* Document library
* Delete/re-index documents
* Rename/delete projects
* Conversation history (per project)
* Rename documents
* Search document
