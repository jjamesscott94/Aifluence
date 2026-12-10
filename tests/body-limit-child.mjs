import { NextRequest } from 'next/server.js';

const mode = process.argv[2];
const oversized = 100_000 + 512 * 1024;

function jsonStream(totalBytes, state) {
  const prefix = Buffer.from('{"name":"key","limit":1,"apiKey":"');
  const suffix = Buffer.from('"}');
  const filler = totalBytes - prefix.length - suffix.length;
  let phase = 0;
  let sentFiller = 0;
  return new ReadableStream({
    pull(controller) {
      let chunk;
      if (phase === 0) {
        chunk = prefix;
        phase = 1;
      } else if (sentFiller < filler) {
        const size = Math.min(64 * 1024, filler - sentFiller);
        chunk = Buffer.alloc(size, 0x61);
        sentFiller += size;
      } else if (phase === 1) {
        chunk = suffix;
        phase = 2;
      } else {
        controller.close();
        return;
      }
      state.bytes += chunk.length;
      controller.enqueue(new Uint8Array(chunk));
    },
  });
}

async function invoke(handler, totalBytes, headers, url) {
  const state = { bytes: 0 };
  const request = new NextRequest(url, {
    method: 'POST',
    headers,
    body: jsonStream(totalBytes, state),
    duplex: 'half',
  });
  let status = 0;
  try {
    const response = await handler(request, { params: { id: 'key-id' } });
    status = response instanceof Response ? response.status : 0;
  } catch {
    status = 0;
  }
  console.log(`status=${status} bytes=${state.bytes}`);
}

if (mode === 'oom-validate-key') {
  const { POST } = await import('../src/app/api/validate-key/route.js');
  await invoke(
    POST,
    24 * 1024 * 1024,
    {
      'content-type': 'application/json',
      'content-length': String(24 * 1024 * 1024),
    },
    'http://127.0.0.1/api/validate-key',
  );
} else if (mode === 'signed-in-create') {
  const { POST } = await import('../src/app/api/api-keys/route.ts');
  await invoke(
    POST,
    oversized,
    {
      'content-type': 'application/json',
      'content-length': String(oversized),
    },
    'http://127.0.0.1/api/api-keys',
  );
} else if (mode === 'signed-in-update') {
  const { PUT } = await import('../src/app/api/api-keys/[id]/route.ts');
  const state = { bytes: 0 };
  const request = new NextRequest('http://127.0.0.1/api/api-keys/key-id', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'content-length': String(oversized),
    },
    body: jsonStream(oversized, state),
    duplex: 'half',
  });
  let status = 0;
  try {
    const response = await PUT(request, { params: { id: 'key-id' } });
    status = response instanceof Response ? response.status : 0;
  } catch {
    status = 0;
  }
  console.log(`status=${status} bytes=${state.bytes}`);
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
