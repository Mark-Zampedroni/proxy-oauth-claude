# claude-oauth-proxy

Lightweight Node.js proxy that exposes an OpenAI-compatible API and forwards requests to Anthropic's Claude API using OAuth tokens.

```
Client (OpenAI format) → claude-oauth-proxy (:3456) → api.anthropic.com/v1/messages
```

## Requirements

- Node.js 22+ (uses native `fetch`, no external dependencies)

## Setup

### 1. Token configuration

The proxy looks for an OAuth token in this order:

1. `ANTHROPIC_OAUTH_TOKEN` environment variable
2. `~/.claude/.credentials` (JSON file with token)

Alternatively, pass `x-api-key` header with a regular Anthropic API key on each request.

### 2. Start the proxy

```bash
npm start
```

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3456` | Listen port |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Upstream API URL |
| `DEFAULT_MODEL` | `claude-opus-4-20250514` | Default model when none specified |
| `ANTHROPIC_OAUTH_TOKEN` | — | OAuth token override |

## Endpoints

### GET /v1/models

Returns available models.

### POST /v1/chat/completions

OpenAI-compatible chat completions endpoint. Supports:

- Streaming (`stream: true`)
- Tool use / function calling
- System messages
- Image content (base64 data URIs)
- Multi-turn conversations with tool results

## Available models

| Alias | Anthropic model ID |
|---|---|
| `claude-opus-4` | `claude-opus-4-20250514` |
| `claude-sonnet-4` | `claude-sonnet-4-20250514` |
| `claude-haiku-4` | `claude-haiku-3-5-20241022` |

## Example

```bash
# List models
curl http://localhost:3456/v1/models

# Chat completion
curl -X POST http://localhost:3456/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-opus-4","messages":[{"role":"user","content":"Say hello"}],"max_tokens":50}'

# With API key
curl -X POST http://localhost:3456/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-api-key: sk-ant-..." \
  -d '{"model":"claude-sonnet-4","messages":[{"role":"user","content":"Hi"}],"max_tokens":50}'
```

## License

MIT
