#!/usr/bin/env node

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// --- Configuration ---
const PORT = parseInt(process.env.PORT || '3456', 10);
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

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
  owned_by: 'anthropic',
  created: Math.floor(Date.now() / 1000),
}));

// --- Request queue (Claude CLI is single-threaded) ---
let requestQueue = Promise.resolve();

function enqueue(fn) {
  const p = requestQueue.then(fn, fn);
  requestQueue = p.catch(() => {});
  return p;
}

// --- Convert OpenAI messages to a single prompt for Claude CLI ---
function messagesToPrompt(messages, tools) {
  const parts = [];
  let systemPrompt = null;

  for (const msg of messages) {
    const role = msg.role;
    let content = '';

    if (typeof msg.content === 'string') {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      content = msg.content
        .filter(b => b.type === 'text')
        .map(b => b.text)
        .join('\n');
    }

    if (role === 'system') {
      systemPrompt = content;
    } else if (role === 'user') {
      parts.push(`[User]: ${content}`);
    } else if (role === 'assistant') {
      if (msg.tool_calls) {
        const toolText = msg.tool_calls.map(tc =>
          `[Tool Call: ${tc.function.name}(${tc.function.arguments})]\n`
        ).join('');
        parts.push(`[Assistant]: ${content}\n${toolText}`);
      } else {
        parts.push(`[Assistant]: ${content}`);
      }
    } else if (role === 'tool') {
      parts.push(`[Tool Result (${msg.name || msg.tool_call_id})]: ${content}`);
    }
  }

  let prompt = '';
  if (systemPrompt) {
    prompt += `<system>\n${systemPrompt}\n</system>\n\n`;
  }
  if (tools && tools.length > 0) {
    prompt += '<tools>\n';
    for (const tool of tools) {
      const fn = tool.function || tool;
      prompt += `- ${fn.name}: ${fn.description || ''}\n`;
      if (fn.parameters) {
        prompt += `  Parameters: ${JSON.stringify(fn.parameters)}\n`;
      }
    }
    prompt += '</tools>\n\n';
    prompt += 'When you need to use a tool, respond with a JSON block:\n';
    prompt += '```json\n{"tool_calls": [{"name": "tool_name", "arguments": {...}}]}\n```\n\n';
  }
  prompt += parts.join('\n\n');

  return prompt;
}

// --- Parse Claude CLI response for tool calls ---
function parseToolCalls(text) {
  // Check if response contains tool call JSON
  const jsonMatch = text.match(/```json\s*\n?([\s\S]*?)\n?```/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[1]);
      if (parsed.tool_calls && Array.isArray(parsed.tool_calls)) {
        return {
          content: text.replace(/```json[\s\S]*?```/, '').trim() || null,
          tool_calls: parsed.tool_calls.map((tc, i) => ({
            id: `call_${Date.now()}_${i}`,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments || {}),
            },
          })),
        };
      }
    } catch {}
  }
  return { content: text, tool_calls: null };
}

// --- Run Claude CLI ---
function runClaude(prompt, model, stream) {
  return new Promise((resolve, reject) => {
    const args = [
      '--print',
      '--permission-mode', 'bypassPermissions',
      '--output-format', stream ? 'stream-json' : 'text',
      '--verbose',
    ];

    // Map model name
    const anthropicModel = MODEL_MAP[model] || model;
    if (anthropicModel) {
      args.push('--model', anthropicModel);
    }

    args.push(prompt);

    const proc = spawn(CLAUDE_BIN, args, {
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Claude CLI exited with code ${code}: ${stderr}`));
      } else {
        resolve(stdout);
      }
    });

    proc.on('error', (err) => {
      reject(err);
    });
  });
}

// --- Run Claude CLI with streaming ---
function runClaudeStream(prompt, model, res) {
  const args = [
    '--print',
    '--permission-mode', 'bypassPermissions',
    '--output-format', 'stream-json',
    '--verbose',
  ];

  const anthropicModel = MODEL_MAP[model] || model;
  if (anthropicModel) {
    args.push('--model', anthropicModel);
  }

  args.push(prompt);

  const proc = spawn(CLAUDE_BIN, args, {
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const chatId = `chatcmpl-${randomHex(12)}`;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  // Send initial chunk
  const initChunk = {
    id: chatId,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  };
  res.write(`data: ${JSON.stringify(initChunk)}\n\n`);

  let buffer = '';
  proc.stdout.on('data', (data) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop(); // keep incomplete line

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        // Claude stream-json emits various event types
        let text = null;
        if (event.type === 'assistant' && event.message) {
          // Text content
          text = event.message;
        } else if (event.type === 'content_block_delta') {
          text = event.delta?.text;
        } else if (event.type === 'result' && event.result) {
          text = event.result;
        } else if (typeof event === 'string') {
          text = event;
        }

        if (text) {
          const chunk = {
            id: chatId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
      } catch {
        // Non-JSON line — treat as raw text
        if (line.trim()) {
          const chunk = {
            id: chatId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { content: line }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
      }
    }
  });

  proc.stderr.on('data', () => {}); // suppress

  proc.on('close', () => {
    // Send final chunk
    const endChunk = {
      id: chatId,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    };
    res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  proc.on('error', (err) => {
    res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
    res.end();
  });
}

// --- Helpers ---
function randomHex(len) {
  return [...Array(len)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function jsonResponse(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// --- HTTP Server ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // GET /v1/models
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    return jsonResponse(res, 200, { object: 'list', data: MODELS_LIST });
  }

  // GET /health
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    return jsonResponse(res, 200, {
      status: 'ok',
      provider: 'claude-cli',
      timestamp: new Date().toISOString(),
    });
  }

  // POST /v1/chat/completions
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const startTime = Date.now();
    try {
      const body = JSON.parse(await readBody(req));
      const model = body.model || 'claude-sonnet-4';
      const messages = body.messages || [];
      const tools = body.tools || null;
      const stream = body.stream || false;

      const prompt = messagesToPrompt(messages, tools);

      if (stream) {
        console.log(`[${new Date().toISOString()}] Stream request model=${model}`);
        return runClaudeStream(prompt, model, res);
      }

      // Non-streaming: queue to serialize CLI calls
      const result = await enqueue(() => runClaude(prompt, model, false));
      const latency = Date.now() - startTime;

      const parsed = tools ? parseToolCalls(result) : { content: result, tool_calls: null };

      const response = {
        id: `chatcmpl-${randomHex(12)}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: parsed.content,
            ...(parsed.tool_calls ? { tool_calls: parsed.tool_calls } : {}),
          },
          finish_reason: parsed.tool_calls ? 'tool_calls' : 'stop',
        }],
        usage: {
          prompt_tokens: Math.ceil(prompt.length / 4),
          completion_tokens: Math.ceil(result.length / 4),
          total_tokens: Math.ceil((prompt.length + result.length) / 4),
        },
      };

      console.log(`[${new Date().toISOString()}] model=${model} status=200 latency=${latency}ms`);
      return jsonResponse(res, 200, response);

    } catch (err) {
      console.error(`[${new Date().toISOString()}] Error: ${err.message}`);
      return jsonResponse(res, 500, {
        error: { message: err.message, type: 'server_error', param: null, code: null },
      });
    }
  }

  // 404
  jsonResponse(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
});

server.listen(PORT, () => {
  console.log(`claude-oauth-proxy listening on port ${PORT}`);
  console.log(`Using Claude CLI: ${CLAUDE_BIN}`);
  console.log(`Models: ${Object.keys(MODEL_MAP).join(', ')}`);
});
