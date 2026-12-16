const { test } = require("node:test");
const assert = require("node:assert/strict");
const { openDatabase } = require("../lib/database");
const { TaskService } = require("../lib/tasks");
const { Workspace } = require("../lib/workspace");
const { CodeReviewService } = require("../lib/code-review-service");
const { GitHubClient } = require("../lib/github");
const { createLlm } = require("../lib/llm");
const { changedLines, selectDiff, validateReview, MAX_DIFF_CHARS } = require("../lib/code-review");
const { fixture, sha } = require("./helpers");

test("diff parser exposes only added lines and rejects comments outside them", () => {
    const lines = changedLines("@@ -4,2 +4,3 @@\n context\n-old\n+new\n+another\n\\ No newline at end of file");
    assert.deepEqual([...lines], [5, 6]);
    assert.throws(() => validateReview({ comments: [{ path: "src/a.js", line: 4, severity: "bug", problem: "Проблема", explanation: "Причина" }] }, new Map([["src/a.js", lines]])), { code: "review_contract" });
    assert.deepEqual(validateReview({ comments: [{ path: "src/a.js", line: 5, severity: "bug", problem: "Проблема", explanation: "Причина" }] }, new Map([["src/a.js", lines]])).comments.length, 1);
});

test("diff selection skips generated and binary files and caps file/patch size", () => {
    const selection = selectDiff([
        { filename: "dist/app.min.js", patch: "@@ -1 +1 @@\n-old\n+new" },
        { filename: "image.png", patch: null },
        { filename: "src/app.js", patch: "@@ -1 +1 @@\n-old\n+new" }
    ]);
    assert.equal(selection.files.length, 1);
    assert.equal(selection.excluded, 2);
    assert.equal(selection.reason, "Часть изменений пропущена: 2 бинарных или генерируемых файлов.");
    assert.equal(selectDiff(Array.from({ length: 51 }, (_, index) => ({ filename: `src/${index}.js`, patch: "+x" }))).limited, true);
    assert.equal(selectDiff([{ filename: "src/large.js", patch: "+".repeat(MAX_DIFF_CHARS + 1) }]).limited, true);
});

async function reviewFixture(t, generate) {
    const f = await fixture(t);
    const database = openDatabase(":memory:");
    const workspace = new Workspace(database, f.store);
    workspace.syncProjects();
    const task = await f.store.put({ id: "task-1", projectId: f.project.id, repositoryId: f.project.repositoryId, installationId: f.project.installationId, branch: "feat/test", state: "branch_created", column: "review", description: "Исправить ошибку", pullRequest: { status: "created", number: 7, url: "https://github.com/example/test/pull/7" } });
    const tasks = new TaskService(f.store, f.github, generate || (async () => ({ comments: [] })), f.projects);
    const service = new CodeReviewService({ tasks, projects: f.projects, generate: generate || (async () => ({ comments: [] })), database, workspace, store: f.store });
    t.after(() => database.close());
    return { ...f, task, tasks, database, workspace, service };
}

test("review posts validated inline comments once and stores the result by head SHA", async (t) => {
    let generations = 0;
    const f = await reviewFixture(t, async () => { generations++; return { comments: [{ path: "src/app.js", line: 2, severity: "bug", problem: "Не проверен ввод", explanation: "Пустое значение приведёт к ошибке." }] }; });
    const first = await f.service.review(f.project.id, 7, false);
    assert.equal(first.state, "completed");
    assert.equal(f.github.reviews.length, 1);
    assert.deepEqual(f.github.reviews[0].comments, [{ path: "src/app.js", line: 2, side: "RIGHT", body: "**Ошибка — Не проверен ввод**\n\nПустое значение приведёт к ошибке." }]);
    assert.equal(f.github.reviews[0].commitId, sha);
    const second = await f.service.review(f.project.id, 7, false);
    assert.equal(second.state, "completed");
    assert.equal(generations, 1);
    assert.equal(f.github.reviews.length, 1);
    const saved = f.tasks.find("task-1").review;
    assert.equal(saved.headSha, sha);
    assert.equal(saved.reviewUrl, first.reviewUrl);
});

test("a review discarded by evidence verification publishes no inline finding", async (t) => {
    const candidate = { path: "src/app.js", line: 2, severity: "performance", problem: "Убрать проверку пустого массива", explanation: "Проверка вне цикла, поэтому ускорения не будет." };
    const responses = [{ comments: [candidate] }, { decisions: [{ id: 1, verdict: "confirmed", explanation: "Замечание о производительности не подтверждается: проверка выполняется один раз." }] }];
    const model = createLlm({}, { fetchFn: async () => Response.json({ choices: [{ message: { content: JSON.stringify(responses.shift()) } }] }) });
    const f = await reviewFixture(t, model);
    const result = await f.service.handleWebhook({ type: "pull_request", action: "synchronize", projectId: f.project.id, number: 7 });
    assert.equal(result.state, "completed");
    assert.equal(responses.length, 0);
    assert.equal(f.github.reviews.length, 1);
    assert.equal(f.github.reviews[0].commitId, sha);
    assert.deepEqual(f.github.reviews[0].comments, []);
    assert.match(result.summary, /не нашла замечаний/u);
});

test("review uses the description of a GitHub PR with no linked task", async (t) => {
    const description = "Функция принимает массив чисел. Для пустого массива результат равен нулю.";
    let taskContext;
    const f = await reviewFixture(t, async (_, { codeReview }) => {
        taskContext = codeReview.task;
        return { comments: [] };
    });
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => {
        const client = forRepository(project);
        const metadata = new GitHubClient(client.config);
        metadata.api = async () => ({
            number: 8, state: "open", draft: false, head: { sha, ref: "feat/average" },
            title: "Среднее арифметическое", body: description
        });
        return { ...client, getPullRequest: metadata.getPullRequest.bind(metadata) };
    };

    const result = await f.service.review(f.project.id, 8, false);
    assert.equal(result.state, "completed");
    assert.deepEqual(taskContext, { title: "Среднее арифметическое", description });
    assert.equal(f.github.reviews[0].commitId, sha);
});

test("head changes during analysis mark the result stale and publish nothing", async (t) => {
    const f = await reviewFixture(t, async () => {
        f.github.headSha = "b".repeat(40);
        return { comments: [] };
    });
    const result = await f.service.review(f.project.id, 7, false);
    assert.equal(result.state, "stale");
    assert.equal(f.github.reviews.length, 0);
    assert.match(f.tasks.find("task-1").review.summary, /новый коммит/i);
});

test("draft PRs are skipped and model failure is recorded as an error", async (t) => {
    const draft = await reviewFixture(t);
    draft.github.pullRequestDraft = true;
    assert.equal((await draft.service.review(draft.project.id, 7, false)).state, "skipped");
    assert.equal(draft.github.reviews.length, 0);
    const broken = await reviewFixture(t, async () => { throw Object.assign(new Error("unavailable"), { code: "llm_unavailable", status: 502 }); });
    const result = await broken.service.review(broken.project.id, 7, false);
    assert.equal(result.state, "error");
    assert.equal(broken.github.reviews.length, 0);
    assert.equal(broken.tasks.find("task-1").review.state, "error");
    broken.service.generate = async () => ({ comments: [] });
    assert.equal((await broken.service.retryTask("task-1")).state, "completed");
    assert.equal(broken.github.reviews.length, 1);
});

test("an abandoned running review can be recovered after its lease expires", async (t) => {
    const f = await reviewFixture(t, async () => ({ comments: [] }));
    f.database.prepare("INSERT INTO code_reviews (id, project_id, pull_request_number, head_sha, state, updated_at) VALUES ('old-run', ?, 7, ?, 'running', '2000-01-01T00:00:00.000Z')")
        .run(f.project.id, sha);
    const result = await f.service.review(f.project.id, 7, false);
    assert.equal(result.state, "completed");
    assert.equal(f.github.reviews.length, 1);
});

test("new commits replace the previous card result, including a queued review after a stale result", async (t) => {
    const f = await reviewFixture(t);
    await f.service.review(f.project.id, 7, false);
    f.github.headSha = "b".repeat(40);
    f.service.generate = async () => {
        assert.equal(f.tasks.find("task-1").review.headSha, "b".repeat(40));
        assert.equal(f.tasks.find("task-1").review.state, "running");
        f.github.headSha = "c".repeat(40);
        return { comments: [] };
    };
    assert.equal((await f.service.review(f.project.id, 7, false)).state, "stale");
    f.service.generate = async () => ({ comments: [] });
    assert.equal((await f.service.handleWebhook({ type: "pull_request", action: "synchronize", projectId: f.project.id, number: 7 })).state, "completed");
    assert.equal(f.tasks.find("task-1").review.headSha, "c".repeat(40));
    assert.equal(f.tasks.find("task-1").review.state, "completed");
    assert.deepEqual(f.github.reviews.map((review) => review.commitId), [sha, "c".repeat(40)]);
});

for (const partial of [false, true]) {
    test(`lost GitHub response recovers the published ${partial ? "partial" : "full"} review without publishing again`, async (t) => {
        let generations = 0;
        const f = await reviewFixture(t, async () => { generations++; return { comments: [] }; });
        const original = f.github.forRepository.bind(f.github);
        let loseResponse = true;
        f.github.forRepository = (project) => {
            const client = original(project);
            const submit = client.submitPullRequestReview;
            const files = client.listPullRequestFiles;
            client.listPullRequestFiles = async () => [
                ...await files(),
                ...(partial ? [{ filename: "image.png" }] : [])
            ];
            client.submitPullRequestReview = async (...args) => {
                const published = await submit(...args);
                if (loseResponse) { loseResponse = false; throw new Error("Response lost"); }
                return published;
            };
            return client;
        };
        assert.equal((await f.service.review(f.project.id, 7, false)).state, "error");
        assert.equal(f.github.reviews.length, 1);
        // Recreate the service to simulate restarting with the persisted run ID.
        const restarted = new CodeReviewService({
            tasks: f.tasks, projects: f.projects, generate: f.service.generate,
            database: f.database, workspace: f.workspace, store: f.store
        });
        const restored = await restarted.retryTask("task-1");
        assert.equal(restored.state, partial ? "limited" : "completed");
        assert.equal(f.tasks.find("task-1").review.reviewUrl, restored.reviewUrl);
        assert.equal(f.tasks.find("task-1").review.state, restored.state);
        assert.ok(!restored.summary.includes("<!--"));
        await restarted.retryTask("task-1");
        assert.equal(generations, 1);
        assert.equal(f.github.reviews.length, 1);
    });
}

test("failure to reconcile published reviews prevents another submission", async (t) => {
    const f = await reviewFixture(t);
    const original = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...original(project),
        findPullRequestReview: async () => { throw new Error("GitHub unavailable"); }
    });
    assert.equal((await f.service.review(f.project.id, 7, false)).state, "error");
    assert.equal(f.github.reviews.length, 0);
});
