# Build: claude-oauth-proxy

Build a lightweight Node.js proxy that exposes an **OpenAI-compatible API** (localhost:3456) and forwards requests to Anthropic's `/v1/messages` endpoint using an OAuth token (Bearer auth).

## Architecture

```
OpenClaw (OpenAI format) → claude-oauth-proxy (:3456) → api.anthropic.com/v1/messages (Bearer OAuth token)
```

## What to build

A single `index.js` file (+ package.json) that:

### 1. OpenAI-compatible endpoints
- `GET /v1/models` — return available models
- `POST /v1/chat/completions` — the main endpoint

### 2. Message translation (OpenAI → Anthropic)
Convert OpenAI chat completion requests to Anthropic Messages API format:
- `messages[].role` mapping (system → separate field, user/assistant direct)
- `messages[].content` — handle both string and array formats (text blocks, images)
- `tools` — OpenAI function format → Anthropic tool format
- `tool_choice` mapping
- `max_tokens` / `temperature` passthrough
- **Tool calls in responses**: Anthropic `tool_use` blocks → OpenAI `tool_calls` array
- **Tool results in requests**: OpenAI `tool` role messages → Anthropic `tool_result` content blocks

### 3. Response translation (Anthropic → OpenAI)
- Convert Anthropic response to OpenAI chat completion format
- Support **streaming** (Anthropic SSE → OpenAI SSE chunks)
- Map `stop_reason` → `finish_reason`
- Include usage stats

### 4. Auth
- Read OAuth token from `~/.claude/` credentials OR `ANTHROPIC_OAUTH_TOKEN` env var
- Pass as `Authorization: Bearer <token>` to api.anthropic.com
- Also support `x-api-key` header passthrough (for regular API keys)

### 5. Token storage
Claude Code stores OAuth tokens. Check these locations:
- `~/.claude/.credentials` or similar JSON file
- The token format is `sk-ant-oat01-*`
- If no stored token found, check `ANTHROPIC_OAUTH_TOKEN` env var
- Print clear error on startup if no token found

### 6. Configuration
- `PORT` env var (default 3456)
- `ANTHROPIC_BASE_URL` env var (default https://api.anthropic.com)
- `DEFAULT_MODEL` env var (default claude-opus-4-20250514)

### 7. Models to expose
Map friendly names to Anthropic model IDs:
- `claude-opus-4` → `claude-opus-4-20250514`
- `claude-sonnet-4` → `claude-sonnet-4-20250514`  
- `claude-haiku-4` → `claude-haiku-3-5-20241022` (or latest)

### Critical details
- **Content arrays**: OpenClaw sends content as arrays of objects `[{type:"text",text:"..."},{type:"image_url",image_url:{url:"data:..."}}]` — must handle both string and array content
- **System messages**: Extract from messages array, put in Anthropic's top-level `system` field
- **Multi-turn tool use**: A conversation may have multiple tool_call/tool_result exchanges
- **Streaming**: Must support `stream: true` — convert Anthropic's `message_start`, `content_block_start`, `content_block_delta`, `message_delta` events to OpenAI's `chat.completion.chunk` format
- **Error passthrough**: Forward Anthropic errors as OpenAI-format errors

### Files to create
1. `package.json` — name: claude-oauth-proxy, deps: none (use native fetch + http)
2. `index.js` — the proxy server (zero external deps, Node 22+ native fetch)
3. `README.md` — setup instructions
4. `.gitignore`

### Quality
- Zero external dependencies (Node 22 has native fetch, http, fs)
- Clean error messages
- Request logging (timestamp, model, status, latency)
- Handle edge cases (empty messages, missing fields, malformed requests)

### Test
After building, test with:
```bash
curl http://localhost:3456/v1/models
curl -X POST http://localhost:3456/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-opus-4","messages":[{"role":"user","content":"Say hello"}],"max_tokens":50}'
```

### Git
- Configure git: Mark-Zampedroni <Mark-Zampedroni@users.noreply.github.com>
- Commit when done with a clean message
- Do NOT push (no remote auth)
