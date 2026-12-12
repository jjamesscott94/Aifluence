import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

// These tests fail while next 14.2.13 is installed. A crafted multipart
// server-action body makes the production server stop answering later
// requests. They pass once that body is rejected and the process keeps serving.
//
// Routes left untested:
// - src/app/api/** route handlers do not run the server-action reply parser.
// - POST /dashboards is handled by next-auth middleware (src/middleware.ts)
//   before the app-page renderer, and a live request did not stick the process.
// - application/x-www-form-urlencoded and text/plain action bodies look up a
//   server-action id before decoding. This app has no server actions, so that
//   lookup returns before the parser. Multipart bodies with a Next-Action
//   header are decoded first, which is what these tests send.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const boundary = "----rscbound";

const pagePaths = [
  "/",
  "/playground",
  "/privacy-policy",
  "/protected",
  "/terms-of-service",
];

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function multipart(parts) {
  const chunks = parts.map(
    (part) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`
  );
  chunks.push(`--${boundary}--\r\n`);
  return chunks.join("");
}

function startServer(port) {
  const child = spawn(
    process.execPath,
    [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(port)],
    {
      cwd: root,
      detached: true,
      env: {
        ...process.env,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
        NEXT_PUBLIC_SUPABASE_ANON_KEY: "placeholder-anon-key",
        NEXTAUTH_SECRET: "placeholder-secret",
        NEXTAUTH_URL: `http://127.0.0.1:${port}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk.toString();
  });
  return {
    child,
    logs: () => logs,
    stop() {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    },
  };
}

async function waitForReady(port, server) {
  const deadline = Date.now() + 20000;
  let lastError = "no response";
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(`next start exited ${server.child.exitCode}\n${server.logs()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready (${lastError})\n${server.logs()}`);
}

function postAction(port, pathname, parts) {
  const request = fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "next-action": "x",
    },
    body: multipart(parts),
    signal: AbortSignal.timeout(3000),
  });
  // A vulnerable server never finishes this request. Callers assert the
  // follow-up request instead of this response.
  request.catch(() => {});
  return request;
}

async function expectFollowUp(port, pathname) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(
    response.status,
    200,
    `${pathname} stopped answering after a crafted server-action request`
  );
}

async function withServer(t, fn) {
  const port = await freePort();
  const server = startServer(port);
  t.after(() => server.stop());
  await waitForReady(port, server);
  try {
    await fn(port);
  } catch (error) {
    const logs = server.logs().trim().slice(-2000);
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(logs ? `${reason}\n--- next start ---\n${logs}` : reason, {
      cause: error,
    });
  }
}

test("a normal server-action post still leaves the server answering", async (t) => {
  await withServer(t, async (port) => {
    const posted = postAction(port, "/", [{ name: "0", value: '"hello"' }]);
    await posted.catch(() => {});
    await expectFollowUp(port, "/privacy-policy");
  });
});

for (const pathname of pagePaths) {
  test(`cyclic server-action body on ${pathname} does not block later requests`, async (t) => {
    await withServer(t, async (port) => {
      await postAction(port, pathname, [{ name: "0", value: '"$@0"' }]);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const followUp = pathname === "/" ? "/privacy-policy" : "/";
      await expectFollowUp(port, followUp);
    });
  });
}

test("a two-chunk cycle does not block later requests", async (t) => {
  await withServer(t, async (port) => {
    await postAction(port, "/playground", [
      { name: "0", value: '"$@1"' },
      { name: "1", value: '"$@0"' },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expectFollowUp(port, "/terms-of-service");
  });
});
