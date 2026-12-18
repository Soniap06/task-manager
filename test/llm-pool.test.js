const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createLlm } = require("../lib/llm");
const { createPool } = require("../lib/llm-pool");
const { AppError } = require("../lib/errors");
const { fixture, specification } = require("./helpers");
const { randomUUID } = require("node:crypto");
const { singleGeneration } = require("../lib/request-limits");
const endpoints = ["http://127.0.0.1:19134/v1/chat/completions", "http://127.0.0.1:19135/v1/chat/completions"];
const config = { endpoint: endpoints[0], endpoints, model: "qwen/qwen3.5-9b", timeoutMs: 1000, healthTimeoutMs: 50, healthIntervalMs: 60000, apiKey: "test-secret-never-log" };
const models = (present = true) => new Response(JSON.stringify({ data: present ? [{ id: config.model }] : [] }));
const reply = () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(specification) } }] }));
const tick = () => new Promise((resolve) => setImmediate(resolve));
function aborting(signal) { return new Promise((resolve, reject) => { if (signal.aborted) reject(new DOMException("aborted", "AbortError")); else signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }); }); }
function client(t, fetchFn, extra = {}) {
    const logs = [];
    const generate = createLlm({ ...config, ...extra }, { fetchFn, logger: (entry) => logs.push(entry) });
    t.after(() => generate.close());
    return { generate, logs };
}

test("pool balances sequential ties and simultaneous requests by active load; identical payloads and no leaked secrets", async (t) => {
    const calls = [];
    let release;
    let held = false;
    const { generate, logs } = client(t, async (url, options) => {
        if (options.method === "GET") { assert.equal(new URL(url).pathname, "/v1/models"); assert.equal(options.headers.Authorization, `Bearer ${config.apiKey}`); return models(); }
        calls.push({ url, body: options.body });
        if (held && url === endpoints[0]) await new Promise((resolve) => { release = resolve; });
        return reply();
    });
    await generate("private task"); await generate("private task");
    assert.deepEqual(calls.map((call) => call.url), endpoints);
    assert.equal(calls[0].body, calls[1].body);
    held = true;
    const first = generate("private task"); await tick();
    await generate("private task");
    assert.equal(calls[2].url, endpoints[0]); assert.equal(calls[3].url, endpoints[1]);
    release(); await first;
    const text = JSON.stringify(logs);
    assert.ok(!text.includes("private task") && !text.includes(config.apiKey));
    assert.ok(logs.some((entry) => entry.event === "selected" && entry.active === 1));
});

for (const healthy of [0, 1]) test(`only server ${healthy + 1} has model; all requests use it`, async (t) => {
    const calls = [];
    const { generate } = client(t, async (url, options) => {
        if (options.method === "GET") {
            if (url.includes(healthy === 0 ? "19135" : "19134")) throw new Error("offline");
            return models();
        }
        calls.push(url); return reply();
    });
    await generate("task"); await generate("task");
    assert.deepEqual(calls, [endpoints[healthy], endpoints[healthy]]);
});

for (const status of [408, 429, 500, 502, 503, 504]) test(`transient HTTP ${status} fails over once`, async (t) => {
    const posts = [];
    const { generate, logs } = client(t, async (url, options) => {
        if (options.method === "GET") return models();
        posts.push(url); return url === endpoints[0] ? new Response("busy", { status }) : reply();
    });
    assert.deepEqual(await generate("task"), specification);
    assert.deepEqual(posts, endpoints);
    assert.ok(logs.some((entry) => entry.event === "failover"));
});

for (const kind of ["network", "timeout", "body-timeout"]) test(`${kind} retries on second server within total budget`, async (t) => {
    const posts = [];
    const { generate } = client(t, async (url, options) => {
        if (options.method === "GET") return models();
        posts.push(url);
        if (url !== endpoints[0]) return reply();
        if (kind === "network") throw new Error("sensitive connection details");
        if (kind === "timeout") return aborting(options.signal);
        return new Response(new ReadableStream({ start(controller) { options.signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true }); } }));
    }, { attemptTimeoutMs: 30 });
    const start = Date.now();
    assert.deepEqual(await generate("task"), specification);
    assert.deepEqual(posts, endpoints);
    assert.ok(Date.now() - start < 1000);
});

for (const kind of ["http400", "http401", "http404", "json", "contract", "refusal"]) test(`permanent ${kind} does not fail over`, async (t) => {
    let posts = 0;
    const { generate } = client(t, async (url, options) => {
        if (options.method === "GET") return models();
        posts++;
        if (kind.startsWith("http")) return new Response("bad", { status: Number(kind.slice(4)) });
        if (kind === "json") return new Response("not json");
        if (kind === "refusal") return new Response(JSON.stringify({ choices: [{ message: { refusal: "no" } }] }));
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"branch":"main"}' } }] }));
    });
    await assert.rejects(generate("task")); assert.equal(posts, 1);
});

test("both offline or missing model return clear safe error without inference", async (t) => {
    let posts = 0;
    const { generate } = client(t, async (url, options) => { if (options.method === "GET") return models(false); posts++; return reply(); });
    await assert.rejects(generate("task"), (error) => error.code === "llm_pool_unavailable" && error.message.includes("Серверы ИИ недоступны"));
    assert.equal(posts, 0);
});

test("each failing server attempted at most once; periodic model checks restore server automatically", async (t) => {
    let online = false;
    const posts = [];
    const pool = createPool({ ...config, healthIntervalMs: 15 }, { logger() {}, fetchFn: async () => models(online) });
    t.after(() => pool.close());
    await assert.rejects(pool.run(async () => reply(), 100), { code: "llm_pool_unavailable" });
    online = true;
    const deadline = Date.now() + 1000;
    while (!pool.status().every((item) => item.healthy) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(pool.status().every((item) => item.healthy));
    await assert.rejects(pool.run(async (endpoint) => { posts.push(endpoint); throw new AppError(502, "llm_unavailable", "offline"); }, 100), { code: "llm_pool_unavailable" });
    assert.deepEqual(posts, endpoints);
    assert.ok(pool.status().every((item) => item.active === 0));
});

test("initial health check cannot exceed generation deadline; close aborts outstanding checks", async (t) => {
    const pool = createPool({ ...config, healthTimeoutMs: 500 }, { logger() {}, fetchFn: (url, options) => aborting(options.signal) });
    t.after(() => pool.close());
    const start = Date.now();
    await assert.rejects(pool.run(async () => reply(), 30), { code: "llm_pool_unavailable" });
    assert.ok(Date.now() - start < 300);
    pool.close();
    await assert.rejects(pool.run(async () => reply(), 100), { code: "llm_pool_closed" });
});

test("failover preserves requestId idempotency and creates no branch before confirmation", async (t) => {
    const f = await fixture(t);
    const { generate } = client(t, async (url, options) => options.method === "GET" ? models() : url === endpoints[0] ? new Response("busy", { status: 503 }) : reply());
    f.service.generate = generate;
    const input = { requestId: randomUUID(), projectId: f.project.id, title: "Добавить привычку" };
    const [a, b] = await Promise.all([f.service.create(input), f.service.create(input)]);
    assert.equal(a.id, b.id); assert.equal(f.store.list().length, 1); assert.equal(f.github.creates, 0);
    const confirm = { title: a.title, description: a.description, answers: [], draftRevision: a.draftRevision };
    await f.service.confirm(a.id, confirm); await f.service.confirm(a.id, confirm);
    assert.equal(f.github.creates, 1);
});

test("generation concurrency limit allows two with pool configuration and still bounds overflow", async () => {
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    const generate = singleGeneration(async () => waiting, 2);
    const a = generate(), b = generate();
    await assert.rejects(generate(), { code: "ai_busy" });
    release(); await Promise.all([a, b]);
    await generate();
});

test("a stale health response cannot immediately restore a server that failed an inference", async (t) => {
    let hold = false;
    let release;
    const pool = createPool(config, { logger() {}, fetchFn: async (url) => {
        if (hold && url.includes("19134")) await new Promise((resolve) => { release = resolve; });
        return models();
    } });
    t.after(() => pool.close());
    await pool.check();
    hold = true;
    const check = pool.check();
    await tick();
    await pool.run(async (endpoint) => { if (endpoint === endpoints[0]) throw new AppError(502, "llm_unavailable", "offline"); return reply(); }, 500);
    release(); await check;
    assert.equal(pool.status()[0].healthy, false);
    hold = false;
    await pool.check();
    assert.equal(pool.status()[0].healthy, true);
});

test("real HTTP transport fails over a stalled response body and closes cleanly", async (t) => {
    const http = require("node:http");
    const servers = [];
    const addresses = [];
    const posts = [];
    for (let i = 0; i < 2; i++) {
        const server = http.createServer((request, response) => {
            if (request.url === "/v1/models") { response.end(JSON.stringify({ data: [{ id: config.model }] })); return; }
            posts.push(i);
            if (i === 0) {
                response.writeHead(200, { "Content-Type": "application/json" });
                response.write('{"choices":');
            } else response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(specification) } }] }));
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        servers.push(server);
        addresses.push(`http://127.0.0.1:${server.address().port}/v1/chat/completions`);
    }
    t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } });
    const logs = [];
    const generate = createLlm({
        ...config, endpoints: addresses, healthTimeoutMs: 2000, attemptTimeoutMs: 1000, timeoutMs: 5000
    }, { logger: (entry) => logs.push(entry) });
    t.after(() => generate.close());
    const status = await generate.checkHealth();
    assert.equal(status.length, 2);
    assert.ok(status.every((server) => server.healthy));
    assert.deepEqual(await generate("task"), specification);
    assert.deepEqual(posts, [0, 1]);
    assert.ok(logs.some((entry) => entry.event === "request_error" && entry.server === 1 && entry.reason === "timeout"));
});

test("all offline retains one failed card and recovers by explicit retry without a duplicate", async (t) => {
    const f = await fixture(t);
    let online = false;
    const { generate } = client(t, async (url, options) => options.method === "GET" ? models(online) : reply());
    f.service.generate = generate;
    const input = { requestId: randomUUID(), projectId: f.project.id, title: "Добавить привычку" };
    const failed = await f.service.create(input);
    assert.equal(failed.state, "generation_error");
    const repeated = await f.service.create(input);
    assert.equal(repeated.id, failed.id);
    assert.equal(f.store.list().length, 1);
    online = true;
    await generate.checkHealth();
    const recovered = await f.service.retry(failed.id);
    assert.equal(recovered.id, failed.id);
    assert.equal(recovered.state, "draft_ready");
    assert.equal(f.store.list().length, 1);
    assert.equal(f.github.creates, 0);
});
