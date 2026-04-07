#!/usr/bin/env node

const http = require('http');
const fs = require('fs');
const path = require('path');

// --- Configuration ---
const PORT = parseInt(process.env.PORT || '3456', 10);
const ANTHROPIC_BASE_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'claude-opus-4-20250514';
const ANTHROPIC_API_VERSION = '2023-06-01';

// --- Model mapping ---
const MODEL_MAP = {
  'claude-opus-4': 'claude-opus-4-20250514',
  'claude-sonnet-4': 'claude-sonnet-4-20250514',
  'claude-haiku-4': 'claude-haiku-3-5-20241022',
};

const MODELS_LIST = [
  ...Object.keys(MODEL_MAP),
  ...new Set(Object.values(MODEL_MAP)),
].map(id => ({
  id,
  object: 'model',
  created: 1700000000,
  owned_by: 'anthropic',
}));

// --- Token discovery ---
function findOAuthToken() {
  // 1. Environment variable
  if (process.env.ANTHROPIC_OAUTH_TOKEN) {
    return process.env.ANTHROPIC_OAUTH_TOKEN;
  }

  // 2. ~/.claude/.credentials
  const credPaths = [
    path.join(process.env.HOME || '', '.claude', '.credentials'),
    path.join(process.env.HOME || '', '.claude', 'credentials'),
    path.join(process.env.HOME || '', '.claude', 'credentials.json'),
  ];

  for (const p of credPaths) {
    try {
      const raw = fs.readFileSync(p, 'utf-8');
      const data = JSON.parse(raw);
      // Token may be top-level or nested
      const token = data.oauth_token || data.token || data.access_token;
      if (token && token.startsWith('sk-ant-oat01-')) return token;
      // Search all string values
      for (const v of Object.values(data)) {
        if (typeof v === 'string' && v.startsWith('sk-ant-oat01-')) return v;
      }
    } catch {
      // file doesn't exist or isn't JSON — skip
    }
  }

  return null;
}

const OAUTH_TOKEN = findOAuthToken();

// --- Helpers ---
function log(method, path, status, latencyMs, model) {
  const ts = new Date().toISOString();
  const modelStr = model ? ` model=${model}` : '';
  console.log(`[${ts}] ${method} ${path} → ${status} (${latencyMs}ms${modelStr})`);
}

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

function errorResponse(res, status, message, type = 'invalid_request_error') {
  jsonResponse(res, status, {
    error: { message, type, param: null, code: null },
  });
}

function resolveModel(model) {
  return MODEL_MAP[model] || model || DEFAULT_MODEL;
}

function generateId() {
  return 'chatcmpl-' + Math.random().toString(36).slice(2, 14);
}

// --- Translation: OpenAI → Anthropic ---
function translateRequest(body) {
  const messages = body.messages || [];
  let system = undefined;
  const anthropicMessages = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      // Collect system messages
      const text = typeof msg.content === 'string'
        ? msg.content
        : (msg.content || []).map(b => b.text || '').join('\n');
      system = system ? system + '\n' + text : text;
      continue;
    }

    if (msg.role === 'tool') {
      // OpenAI tool result → Anthropic tool_result content block
      anthropicMessages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: msg.tool_call_id,
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
        }],
      });
      continue;
    }

    if (msg.role === 'assistant' && msg.tool_calls) {
      // Assistant message with tool calls
      const content = [];
      if (msg.content) {
        content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) });
      }
      for (const tc of msg.tool_calls) {
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input: typeof tc.function.arguments === 'string'
            ? JSON.parse(tc.function.arguments)
            : tc.function.arguments,
        });
      }
      anthropicMessages.push({ role: 'assistant', content });
      continue;
    }

    // Regular user/assistant message
    anthropicMessages.push({
      role: msg.role,
      content: translateContent(msg.content),
    });
  }

  // Merge consecutive same-role messages (Anthropic requires alternating roles)
  const merged = [];
  for (const msg of anthropicMessages) {
    if (merged.length > 0 && merged[merged.length - 1].role === msg.role) {
      const prev = merged[merged.length - 1];
      const prevContent = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }];
      const curContent = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }];
      prev.content = [...prevContent, ...curContent];
    } else {
      merged.push(msg);
    }
  }

  const anthropicBody = {
    model: resolveModel(body.model),
    messages: merged,
    max_tokens: body.max_tokens || 4096,
  };

  if (system) anthropicBody.system = system;
  if (body.temperature !== undefined) anthropicBody.temperature = body.temperature;
  if (body.top_p !== undefined) anthropicBody.top_p = body.top_p;
  if (body.stream) anthropicBody.stream = true;

  // Tools translation
  if (body.tools && body.tools.length > 0) {
    anthropicBody.tools = body.tools.map(t => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
  }

  // Tool choice
  if (body.tool_choice) {
    if (body.tool_choice === 'auto') {
      anthropicBody.tool_choice = { type: 'auto' };
    } else if (body.tool_choice === 'none') {
      // Don't send tools
      delete anthropicBody.tools;
    } else if (body.tool_choice === 'required') {
      anthropicBody.tool_choice = { type: 'any' };
    } else if (typeof body.tool_choice === 'object' && body.tool_choice.function) {
      anthropicBody.tool_choice = { type: 'tool', name: body.tool_choice.function.name };
    }
  }

  return anthropicBody;
}

function translateContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);

  const blocks = [];
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' && part.image_url) {
      const url = part.image_url.url || '';
      if (url.startsWith('data:')) {
        const match = url.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (match) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: match[1], data: match[2] },
          });
        }
      } else {
        blocks.push({
          type: 'image',
          source: { type: 'url', url },
        });
      }
    }
  }
  return blocks.length > 0 ? blocks : '';
}

// --- Translation: Anthropic → OpenAI ---
function translateResponse(anthropicRes, model, requestId) {
  const id = requestId || generateId();
  const created = Math.floor(Date.now() / 1000);

  const message = { role: 'assistant', content: null, tool_calls: undefined };
  const textParts = [];
  const toolCalls = [];

  for (const block of (anthropicRes.content || [])) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input),
        },
      });
    }
  }

  message.content = textParts.length > 0 ? textParts.join('') : null;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id,
    object: 'chat.completion',
    created,
    model: model,
    choices: [{
      index: 0,
      message,
      finish_reason: mapStopReason(anthropicRes.stop_reason),
    }],
    usage: {
      prompt_tokens: anthropicRes.usage?.input_tokens || 0,
      completion_tokens: anthropicRes.usage?.output_tokens || 0,
      total_tokens: (anthropicRes.usage?.input_tokens || 0) + (anthropicRes.usage?.output_tokens || 0),
    },
  };
}

function mapStopReason(reason) {
  switch (reason) {
    case 'end_turn': return 'stop';
    case 'stop_sequence': return 'stop';
    case 'max_tokens': return 'length';
    case 'tool_use': return 'tool_calls';
    default: return 'stop';
  }
}

// --- Streaming ---
async function handleStreaming(anthropicRes, res, model) {
  const id = generateId();
  const created = Math.floor(Date.now() / 1000);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  function sendChunk(delta, finishReason = null) {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{
        index: 0,
        delta,
        finish_reason: finishReason,
      }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }

  // Send initial role chunk
  sendChunk({ role: 'assistant', content: '' });

  let currentToolIndex = -1;
  let inputJsonBuf = '';

  const body = anthropicRes.body;
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const rawChunk of body) {
    buffer += decoder.decode(rawChunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (line.startsWith('data: ')) {
        const data = line.slice(6).trim();
        if (!data || data === '[DONE]') continue;

        let event;
        try { event = JSON.parse(data); } catch { continue; }

        switch (event.type) {
          case 'content_block_start': {
            const block = event.content_block;
            if (block.type === 'tool_use') {
              currentToolIndex++;
              sendChunk({
                tool_calls: [{
                  index: currentToolIndex,
                  id: block.id,
                  type: 'function',
                  function: { name: block.name, arguments: '' },
                }],
              });
              inputJsonBuf = '';
            }
            break;
          }
          case 'content_block_delta': {
            const delta = event.delta;
            if (delta.type === 'text_delta') {
              sendChunk({ content: delta.text });
            } else if (delta.type === 'input_json_delta') {
              inputJsonBuf += delta.partial_json;
              sendChunk({
                tool_calls: [{
                  index: currentToolIndex,
                  function: { arguments: delta.partial_json },
                }],
              });
            }
            break;
          }
          case 'message_delta': {
            const finishReason = mapStopReason(event.delta?.stop_reason);
            sendChunk({}, finishReason);
            break;
          }
          // message_start, content_block_stop, message_stop — no action needed for OpenAI format
        }
      }
    }
  }

  res.write('data: [DONE]\n\n');
  res.end();
}

// --- Auth headers ---
function buildHeaders(incomingHeaders) {
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_API_VERSION,
  };

  // Pass through x-api-key if present
  if (incomingHeaders['x-api-key']) {
    headers['x-api-key'] = incomingHeaders['x-api-key'];
    return headers;
  }

  // Use OAuth token
  if (OAUTH_TOKEN) {
    headers['Authorization'] = `Bearer ${OAUTH_TOKEN}`;
  }

  return headers;
}

// --- Request body reader ---
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// --- Routes ---
async function handleRequest(req, res) {
  const start = Date.now();
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
    });
    res.end();
    return;
  }

  // GET /v1/models
  if (req.method === 'GET' && pathname === '/v1/models') {
    log(req.method, pathname, 200, Date.now() - start);
    return jsonResponse(res, 200, { object: 'list', data: MODELS_LIST });
  }

  // POST /v1/chat/completions
  if (req.method === 'POST' && pathname === '/v1/chat/completions') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      log(req.method, pathname, 400, Date.now() - start);
      return errorResponse(res, 400, 'Invalid JSON request body');
    }

    if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) {
      log(req.method, pathname, 400, Date.now() - start);
      return errorResponse(res, 400, 'messages array is required and must not be empty');
    }

    const anthropicBody = translateRequest(body);
    const model = anthropicBody.model;
    const isStream = !!body.stream;

    try {
      const anthropicRes = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers: buildHeaders(req.headers),
        body: JSON.stringify(anthropicBody),
      });

      if (!anthropicRes.ok && !isStream) {
        const errBody = await anthropicRes.text();
        log(req.method, pathname, anthropicRes.status, Date.now() - start, model);
        let parsed;
        try { parsed = JSON.parse(errBody); } catch { parsed = null; }
        return errorResponse(
          res,
          anthropicRes.status,
          parsed?.error?.message || errBody,
          parsed?.error?.type || 'api_error'
        );
      }

      if (!anthropicRes.ok && isStream) {
        const errBody = await anthropicRes.text();
        log(req.method, pathname, anthropicRes.status, Date.now() - start, model);
        let parsed;
        try { parsed = JSON.parse(errBody); } catch { parsed = null; }
        return errorResponse(
          res,
          anthropicRes.status,
          parsed?.error?.message || errBody,
          parsed?.error?.type || 'api_error'
        );
      }

      if (isStream) {
        await handleStreaming(anthropicRes, res, model);
        log(req.method, pathname, 200, Date.now() - start, model);
      } else {
        const data = await anthropicRes.json();
        const openaiRes = translateResponse(data, model);
        log(req.method, pathname, 200, Date.now() - start, model);
        return jsonResponse(res, 200, openaiRes);
      }
    } catch (err) {
      log(req.method, pathname, 502, Date.now() - start, model);
      return errorResponse(res, 502, `Upstream error: ${err.message}`, 'api_error');
    }
    return;
  }

  // Health check
  if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
    log(req.method, pathname, 200, Date.now() - start);
    return jsonResponse(res, 200, { status: 'ok', version: '1.0.0' });
  }

  // 404
  log(req.method, pathname, 404, Date.now() - start);
  return errorResponse(res, 404, `Not found: ${pathname}`);
}

// --- Server ---
const server = http.createServer(handleRequest);

server.listen(PORT, () => {
  console.log(`\nclaude-oauth-proxy v1.0.0`);
  console.log(`Listening on http://localhost:${PORT}`);
  console.log(`Upstream: ${ANTHROPIC_BASE_URL}`);
  console.log(`Default model: ${DEFAULT_MODEL}`);
  if (OAUTH_TOKEN) {
    console.log(`Auth: OAuth token (${OAUTH_TOKEN.slice(0, 16)}...)`);
  } else {
    console.warn('\n⚠  No OAuth token found. Set ANTHROPIC_OAUTH_TOKEN or place credentials in ~/.claude/.credentials');
    console.warn('   Requests will fail unless an x-api-key header is provided.\n');
  }
});
