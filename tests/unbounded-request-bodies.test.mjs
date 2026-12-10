import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server.js';

const require = createRequire(import.meta.url);
const { NodeNextRequest } = require('next/dist/server/base-http/node.js');
const {
  NextRequestAdapter,
  signalFromNodeResponse,
} = require('next/dist/server/web/spec-extension/adapters/next-request.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Cap from the finding's remediation. Bodies at this size are still accepted.
 * Anything larger must be refused before the handler buffers the payload.
 */
const MAX_BYTES = 100_000;
const CHUNK_SLACK = 64 * 1024;
const OVERSIZED_BYTES = MAX_BYTES + 512 * 1024;

process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'http://127.0.0.1:9';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= 'test-anon-key-placeholder';

const { POST: validateKey } = await import('../src/app/api/validate-key/route.js');
const { POST: summarizeRepo } = await import('../src/app/api/github-summarizer/route.js');
const { POST: nextAuthPost } = await import('../src/app/api/auth/[...nextauth]/route.ts');

function jsonChunks(totalBytes) {
  const prefix = Buffer.from('{"apiKey":"');
  const suffix = Buffer.from('"}');
  if (totalBytes < prefix.length + suffix.length) {
    throw new Error(`totalBytes ${totalBytes} is smaller than the JSON envelope`);
  }
  const filler = totalBytes - prefix.length - suffix.length;
  const chunks = [prefix];
  let remaining = filler;
  while (remaining > 0) {
    const size = Math.min(8 * 1024, remaining);
    chunks.push(Buffer.alloc(size, 0x61));
    remaining -= size;
  }
  chunks.push(suffix);
  return chunks;
}

function countingJsonStream(totalBytes, state) {
  const chunks = jsonChunks(totalBytes);
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[index++];
      state.bytes += chunk.length;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
}

function trackIncomingBody(req) {
  const state = { bytes: 0 };
  const original = req[Symbol.asyncIterator].bind(req);
  req[Symbol.asyncIterator] = function trackedIterator() {
    const iterator = original();
    return {
      async next() {
        const step = await iterator.next();
        if (step.value != null) {
          state.bytes += step.value.length ?? step.value.byteLength ?? 0;
        }
        return step;
      },
      return(value) {
        return iterator.return ? iterator.return(value) : Promise.resolve({ done: true, value });
      },
      throw(error) {
        return iterator.throw ? iterator.throw(error) : Promise.reject(error);
      },
    };
  };
  return state;
}

/**
 * Same request assembly the App Router uses before it calls the route handler:
 * NodeNextRequest, then NextRequestAdapter.fromBaseNextRequest.
 */
async function withRoute(handler, fn) {
  let bytes = 0;
  const server = http.createServer(async (req, res) => {
    const state = trackIncomingBody(req);
    try {
      const nodeReq = new NodeNextRequest(req);
      const request = NextRequestAdapter.fromBaseNextRequest(
        nodeReq,
        signalFromNodeResponse(res),
      );
      const response = await handler(request, { params: { id: 'key-id' } });
      bytes = state.bytes;
      if (!(response instanceof Response)) {
        res.statusCode = 500;
        res.end('handler did not return a Response');
        return;
      }
      res.statusCode = response.status;
      const payload = Buffer.from(await response.arrayBuffer());
      res.end(payload);
    } catch (error) {
      bytes = state.bytes;
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : String(error));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({ port, bytesRead: () => bytes });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function postBody({ port, path, headers, totalBytes }) {
  const chunks = jsonChunks(totalBytes);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers,
      },
      (res) => {
        const parts = [];
        res.on('data', (part) => parts.push(part));
        res.on('end', () => {
          finish({
            status: res.statusCode,
            body: Buffer.concat(parts).toString('utf8'),
          });
        });
        res.on('error', fail);
        res.on('aborted', () => finish({ status: res.statusCode, body: '' }));
      },
    );
    req.setTimeout(10_000, () => {
      req.destroy();
      fail(new Error('request timed out'));
    });
    req.on('error', (error) => {
      if (settled) return;
      fail(error);
    });

    let index = 0;
    const writeNext = () => {
      if (req.destroyed || settled) return;
      if (index >= chunks.length) {
        req.end();
        return;
      }
      const ok = req.write(chunks[index++]);
      if (ok) setImmediate(writeNext);
      else req.once('drain', writeNext);
    };
    writeNext();
  });
}

async function invokeDirect(handler, { url, headers, totalBytes }) {
  const state = { bytes: 0 };
  const request = new NextRequest(url, {
    method: 'POST',
    headers,
    body: countingJsonStream(totalBytes, state),
    duplex: 'half',
  });
  try {
    const response = await handler(request, { params: { id: 'key-id' } });
    const body = response instanceof Response ? await response.text() : '';
    return {
      status: response instanceof Response ? response.status : 0,
      body,
      bytes: state.bytes,
    };
  } catch (error) {
    return {
      status: 0,
      body: error instanceof Error ? error.message : String(error),
      bytes: state.bytes,
    };
  }
}

function assertBodyCapped(bytes, totalBytes) {
  assert.ok(
    bytes <= MAX_BYTES + CHUNK_SLACK,
    `handler buffered ${bytes} bytes; cap is ${MAX_BYTES}`,
  );
  assert.ok(bytes < totalBytes, `handler consumed the entire ${totalBytes}-byte body`);
}

test('validate-key refuses an oversized declared body before buffering it', async () => {
  const result = await withRoute(validateKey, async ({ port, bytesRead }) => {
    const response = await postBody({
      port,
      path: '/api/validate-key',
      headers: {
        'content-type': 'application/json',
        'content-length': String(OVERSIZED_BYTES),
      },
      totalBytes: OVERSIZED_BYTES,
    });
    return { ...response, bytes: bytesRead() };
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('validate-key refuses an oversized chunked body with no content-length', async () => {
  const result = await withRoute(validateKey, async ({ port, bytesRead }) => {
    const response = await postBody({
      port,
      path: '/api/validate-key',
      headers: { 'content-type': 'application/json' },
      totalBytes: OVERSIZED_BYTES,
    });
    return { ...response, bytes: bytesRead() };
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('validate-key stops reading when the stream outgrows a small content-length', async () => {
  const declared = 1024;
  const result = await invokeDirect(validateKey, {
    url: 'http://127.0.0.1/api/validate-key',
    headers: {
      'content-type': 'application/json',
      'content-length': String(declared),
    },
    totalBytes: OVERSIZED_BYTES,
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('validate-key still accepts a JSON body at the size cap', async () => {
  const result = await invokeDirect(validateKey, {
    url: 'http://127.0.0.1/api/validate-key',
    headers: {
      'content-type': 'application/json',
      'content-length': String(MAX_BYTES),
    },
    totalBytes: MAX_BYTES,
  });

  assert.notEqual(result.status, 413);
  assert.equal(result.bytes, MAX_BYTES);
});

test('github summarizer rejects a missing API key before reading the body', async () => {
  const result = await withRoute(summarizeRepo, async ({ port, bytesRead }) => {
    const response = await postBody({
      port,
      path: '/api/github-summarizer',
      headers: {
        'content-type': 'application/json',
        'content-length': String(OVERSIZED_BYTES),
      },
      totalBytes: OVERSIZED_BYTES,
    });
    return { ...response, bytes: bytesRead() };
  });

  assert.ok(result.status === 400 || result.status === 413, `status ${result.status}`);
  assert.equal(result.bytes, 0);
});

test('github summarizer caps the body when an API key header is present', async () => {
  const result = await withRoute(summarizeRepo, async ({ port, bytesRead }) => {
    const response = await postBody({
      port,
      path: '/api/github-summarizer',
      headers: {
        'content-type': 'application/json',
        'content-length': String(OVERSIZED_BYTES),
        'x-api-key': 'test-api-key-placeholder',
      },
      totalBytes: OVERSIZED_BYTES,
    });
    return { ...response, bytes: bytesRead() };
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('github summarizer caps a chunked body even when an API key header is present', async () => {
  const result = await invokeDirect(summarizeRepo, {
    url: 'http://127.0.0.1/api/github-summarizer',
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'test-api-key-placeholder',
    },
    totalBytes: OVERSIZED_BYTES,
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('github summarizer stops reading when the stream outgrows a small content-length', async () => {
  const result = await invokeDirect(summarizeRepo, {
    url: 'http://127.0.0.1/api/github-summarizer',
    headers: {
      'content-type': 'application/json',
      'content-length': '1024',
      'x-api-key': 'test-api-key-placeholder',
    },
    totalBytes: OVERSIZED_BYTES,
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('next-auth POST refuses an oversized body before buffering it', async () => {
  const result = await withRoute(nextAuthPost, async ({ port, bytesRead }) => {
    const response = await postBody({
      port,
      path: '/api/auth/callback/credentials',
      headers: {
        'content-type': 'application/json',
        'content-length': String(OVERSIZED_BYTES),
      },
      totalBytes: OVERSIZED_BYTES,
    });
    return { ...response, bytes: bytesRead() };
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('next-auth POST refuses an oversized chunked body before buffering it', async () => {
  const result = await invokeDirect(nextAuthPost, {
    url: 'http://127.0.0.1/api/auth/callback/credentials',
    headers: { 'content-type': 'application/json' },
    totalBytes: OVERSIZED_BYTES,
  });

  assert.equal(result.status, 413);
  assertBodyCapped(result.bytes, OVERSIZED_BYTES);
});

test('a signed-in api key create still refuses an oversized body before buffering it', async () => {
  const child = await runChild('signed-in-create');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.reportedStatus, 413);
  assertBodyCapped(child.reportedBytes, OVERSIZED_BYTES);
});

test('a signed-in api key update still refuses an oversized body before buffering it', async () => {
  const child = await runChild('signed-in-update');
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.reportedStatus, 413);
  assertBodyCapped(child.reportedBytes, OVERSIZED_BYTES);
});

test('an oversized validate-key body crashes a memory-limited process until the route rejects it', async () => {
  const child = await runChild('oom-validate-key', { maxOldSpaceMb: 64 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.reportedStatus, 413);
});

function runChild(mode, { maxOldSpaceMb } = {}) {
  const args = [];
  if (maxOldSpaceMb) args.push(`--max-old-space-size=${maxOldSpaceMb}`);
  args.push(
    '--experimental-strip-types',
    '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
    '--import',
    './tests/register-loader.mjs',
    './tests/body-limit-child.mjs',
    mode,
  );

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:9',
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key-placeholder',
        MOCK_SESSION_USER: mode.startsWith('signed-in') ? '1' : '',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      const match = stdout.match(/status=(\d+)\s+bytes=(\d+)/);
      resolve({
        status: signal ? 1 : status,
        signal,
        stdout,
        stderr,
        reportedStatus: match ? Number(match[1]) : 0,
        reportedBytes: match ? Number(match[2]) : Number.MAX_SAFE_INTEGER,
      });
    });
  });
}
