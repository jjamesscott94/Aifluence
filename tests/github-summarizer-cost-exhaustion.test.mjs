import assert from "node:assert/strict";
import http from "node:http";
import { register } from "node:module";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { encodingForModel } from "js-tiktoken";
import { getModelContextSize } from "@langchain/core/language_models/base";

register("./ts-loader.mjs", {
  parentURL: import.meta.url,
});

const PLACEHOLDER_OPENAI_KEY = "placeholder-openai-key";
const SUPABASE_URL = "http://supabase.test";
const API_KEY = "user-api-key";

process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "placeholder-supabase-anon-key";
process.env.OPENAI_API_KEY = PLACEHOLDER_OPENAI_KEY;
delete process.env.OPENAI_BASE_URL;

const originalSetTimeout = globalThis.setTimeout;
const originalFetch = globalThis.fetch;
const timeoutDelays = [];

globalThis.setTimeout = function patchedSetTimeout(fn, ms, ...args) {
  if (typeof ms === "number") {
    timeoutDelays.push(ms);
  }
  return originalSetTimeout(fn, ms, ...args);
};

const keys = new Map();

function resetKeys(rows) {
  keys.clear();
  for (const row of rows) {
    keys.set(row.value, { ...row });
  }
}

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) ?? "";
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key ? String(headers[key]) : "";
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function matchesFilters(row, url) {
  for (const [column, raw] of url.searchParams.entries()) {
    if (column === "select" || column === "on_conflict" || column === "order") continue;
    const parsed = /^(eq|neq|lt|lte|gt|gte)\.(.*)$/.exec(raw);
    if (!parsed) continue;
    const actual = row[column];
    const decoded = decodeURIComponent(parsed[2]);
    const numeric = Number(decoded);
    const compareAsNumber = typeof actual === "number" && decoded !== "" && !Number.isNaN(numeric);
    const left = compareAsNumber ? actual : String(actual);
    const right = compareAsNumber ? numeric : decoded;
    switch (parsed[1]) {
      case "eq":
        if (left !== right) return false;
        break;
      case "neq":
        if (left === right) return false;
        break;
      case "lt":
        if (!(left < right)) return false;
        break;
      case "lte":
        if (!(left <= right)) return false;
        break;
      case "gt":
        if (!(left > right)) return false;
        break;
      case "gte":
        if (!(left >= right)) return false;
        break;
      default:
        break;
    }
  }
  return true;
}

globalThis.fetch = async function appFetch(input, init) {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname === "supabase.test") {
    return handleSupabase(url, init);
  }
  if (url.hostname === "api.github.com") {
    return handleGitHub(url);
  }
  return originalFetch(input, init);
};

async function handleSupabase(url, init) {
  const method = (init?.method ?? "GET").toUpperCase();
  const value = [...keys.values()];
  if (method === "GET") {
    // Snapshot before yielding. A real round trip returns the row as it was
    // when the read started, so concurrent callers can all pass the quota check.
    const matched = value
      .filter((row) => matchesFilters(row, url))
      .map((row) => ({ ...row }));
    await new Promise((resolve) => originalSetTimeout(resolve, 40));
    return jsonResponse(matched);
  }
  if (method === "PATCH") {
    const body = JSON.parse(init.body);
    const matched = value.filter((row) => matchesFilters(row, url));
    for (const row of matched) {
      Object.assign(row, body);
    }
    const prefer = headerValue(init?.headers, "prefer");
    if (prefer.includes("return=representation")) {
      return jsonResponse(matched.map((row) => ({ ...row })));
    }
    return new Response(null, { status: 204 });
  }
  return jsonResponse({ message: `unexpected supabase ${method}` }, 500);
}

let readmeBody = "A small repository readme.";

function handleGitHub(url) {
  if (url.pathname.endsWith("/readme")) {
    return new Response(readmeBody, {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }
  if (url.pathname.endsWith("/releases/latest")) {
    return jsonResponse({ message: "Not Found" }, 404);
  }
  return jsonResponse({
    stargazers_count: 3,
    homepage: null,
    license: { spdx_id: "MIT" },
  });
}

const modelCalls = [];
let holdModel = null;
let modelServer;

function chatCompletionResponse() {
  return {
    id: "chatcmpl-placeholder",
    object: "chat.completion",
    created: 0,
    model: "gpt-3.5-turbo",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call-placeholder",
              type: "function",
              function: {
                name: "extract",
                arguments: JSON.stringify({
                  summary: "short summary",
                  cool_facts: ["one", "two"],
                }),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

before(async () => {
  modelServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(raw);
    const abortDelay = timeoutDelays.at(-1);
    modelCalls.push({ body, abortDelay, at: Date.now() });
    if (holdModel) await holdModel;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(chatCompletionResponse()));
  });
  await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const { port } = modelServer.address();
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
});

after(() => {
  modelServer?.close();
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
});

const { POST } = await import("../src/app/api/github-summarizer/route.js");

function postSummarizer(apiKey = API_KEY) {
  return POST(
    new Request("http://localhost/api/github-summarizer", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({
        githubUrl: "https://github.com/attacker/large-readme",
      }),
    }),
  );
}

function promptText(body) {
  return body.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    )
    .join("\n");
}

describe("github summarizer cost bounds", { concurrency: 1 }, () => {
  test("a readme large enough to fill the model context is not forwarded in full", async () => {
    holdModel = null;
    modelCalls.length = 0;
    resetKeys([{ id: "k1", value: API_KEY, usage: 0, limit: 5 }]);

    const encoding = encodingForModel("gpt-3.5-turbo");
    const filler = "alpha ";
    const tail = "README_TAIL_SENTINEL";
    // Larger than the context window the shipped client records for the default model.
    readmeBody = filler.repeat(20_000) + tail;
    const readmeTokens = encoding.encode(readmeBody).length;
    const contextTokens = getModelContextSize("gpt-3.5-turbo");
    assert.ok(
      readmeTokens > contextTokens,
      `fixture must exceed the model context (${readmeTokens} tokens vs ${contextTokens})`,
    );

    const response = await postSummarizer();
    const forwarded = modelCalls.at(-1);

    if (!forwarded) {
      assert.notEqual(
        response.status,
        200,
        "an oversized readme was accepted without a bounded model call",
      );
      return;
    }

    const text = promptText(forwarded.body);
    const forwardedTokens = encoding.encode(text).length;
    assert.ok(
      forwardedTokens * 2 < contextTokens,
      `model prompt is ${forwardedTokens} tokens, which can fill the ${contextTokens}-token context`,
    );
    assert.equal(
      text.includes(tail),
      false,
      "the tail of an oversized readme reached the model prompt",
    );
  });

  test("a normal readme is summarized with an explicit output token cap below the context window", async () => {
    holdModel = null;
    modelCalls.length = 0;
    resetKeys([{ id: "k1", value: API_KEY, usage: 0, limit: 5 }]);
    readmeBody = "This repository parses CSV files and prints a chart.";

    const response = await postSummarizer();
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(modelCalls.length, 1);

    const body = modelCalls[0].body;
    const contextTokens = getModelContextSize(body.model);
    const outputCap = body.max_tokens ?? body.max_completion_tokens;
    assert.equal(typeof outputCap, "number");
    assert.ok(Number.isFinite(outputCap));
    assert.ok(outputCap > 0);
    assert.ok(
      outputCap < contextTokens,
      `output cap ${outputCap} does not stay below the ${contextTokens}-token context`,
    );
  });

  test("parallel calls cannot exceed the key's remaining request quota", async () => {
    holdModel = null;
    modelCalls.length = 0;
    resetKeys([{ id: "k1", value: API_KEY, usage: 0, limit: 1 }]);
    readmeBody = "Short readme for a quota probe.";

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => postSummarizer()),
    );
    const billed = modelCalls.length;
    assert.ok(
      billed <= 1,
      `${billed} model calls were billed for a key with one request of quota left`,
    );
    const allowed = responses.filter((response) => response.status === 200);
    assert.ok(allowed.length <= 1);
  });

  test("a hung model call is aborted well inside the provider default timeout", async () => {
    holdModel = null;
    modelCalls.length = 0;
    timeoutDelays.length = 0;
    resetKeys([{ id: "k1", value: API_KEY, usage: 0, limit: 5 }]);
    readmeBody = "Short readme for a timeout probe.";

    const response = await postSummarizer();
    assert.equal(modelCalls.length, 1);
    await response.json().catch(() => {});

    const scheduled = timeoutDelays.filter((delay) => delay >= 1000);
    const abortDelay = scheduled.length === 0 ? undefined : Math.max(...scheduled);
    // The OpenAI client this app ships waits 10 minutes when no timeout is set.
    // Holding a worker that long is the unbounded case; two minutes is the ceiling.
    const providerDefaultMs = 600_000;
    assert.equal(typeof abortDelay, "number");
    assert.ok(
      abortDelay < providerDefaultMs && abortDelay <= 120_000,
      `chat request stays open for ${abortDelay}ms (scheduled ${scheduled.join(", ")})`,
    );
  });
});
