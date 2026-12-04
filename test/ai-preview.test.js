const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createLlm } = require("../lib/llm");
const { loadConfig } = require("../lib/config");
const { specification } = require("./helpers");

test("shared local/cloud AI client sends the optional key only as server Authorization", async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "task-manager-ai-preview-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const config = loadConfig({ AI_API_KEY: "test-cloud-key" }, root).llm;
    assert.equal(config.apiKey, "test-cloud-key");
    const generate = createLlm(config, { fetchFn: async (url, request) => {
        assert.equal(request.headers.Authorization, "Bearer test-cloud-key");
        assert.ok(!request.body.includes("test-cloud-key"));
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(specification) } }] }));
    } });
    assert.deepEqual(await generate("Форма доступна"), specification);
});
