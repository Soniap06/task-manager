const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { createApp } = require("../server");
const { GitHubClient } = require("../lib/github");
const { AppError } = require("../lib/errors");
const { TestAssistant } = require("../lib/test-assistant");
const { documentationFiles, documentationName } = require("../lib/documentation-proposal");
const { selectedFiles, demoDir, demoRepositoryDir, proposalDiff, runTestProposal } = require("../lib/test-proposal");
const { fixture, sha } = require("./helpers");

const passed = { cases: [
    { name: "Среднее двух чисел", values: [2, 4], expected: 3 },
    { name: "Пустой массив", values: [], expected: 0 }
] };
const failed = { cases: [{ name: "Неверное ожидание", values: [2, 4], expected: 2 }] };
const suggested = { cases: passed.cases.map(({ name, values }) => ({ name, values })) };

test("the test assistant preserves exact input arrays and explicit expectations without asking the model", async () => {
    const source = await readFile(path.join(demoDir, "average.cjs"), "utf8");
    const checker = await readFile(path.join(demoDir, "check.cjs"), "utf8");
    const assistant = new TestAssistant(null, null, () => assert.fail("Explicit inputs must not be sent to the model"));
    const prepare = (description, existing = { cases: [] }) => assistant.prepareTests({
        async readFilesAtCommit() { return [source, JSON.stringify(existing), checker]; }
    }, sha, { title: "Тесты для среднего", description });
    const result = await prepare("Проверить функцию среднего ровно на этих четырёх примерах: [2, 4] → 3; [-4, -2] → -3; [7] → 7; [] → 0.");
    assert.deepEqual(JSON.parse(result.content).cases.map(({ values, expected }) => [values, expected]), [
        [[2, 4], 3], [[-4, -2], -3], [[7], 7], [[], 0]
    ]);
    assert.equal(result.check.status, "passed");

    await assert.rejects(prepare("Ровно четыре примера: [2, 4] → 3; [7] → 7."), { code: "test_case_count" });
    await assert.rejects(prepare("Ровно два теста: [2, 4]; [2, 4]."), { code: "test_case_inputs" });
    await assert.rejects(prepare("Проверить [2, 4] → число."), { code: "test_cases" });
    await assert.rejects(prepare("Проверить [2, 4] → 3.", failed), { code: "test_case_conflict" });

    const explicitFailure = await prepare("Проверить [2, 4] → 2.");
    assert.equal(explicitFailure.check.status, "failed");
    assert.deepEqual(explicitFailure.check.failures.map(({ values, expected, actual }) => [values, expected, actual]), [
        [[2, 4], 2, 3]
    ]);
    const inputOnly = await prepare("Ровно два теста: [-2, 1]; [9].");
    assert.deepEqual(JSON.parse(inputOnly.content).cases.map(({ expected }) => expected), [-0.5, 9]);
});

test("a Tests card previews pinned files and applies only confirmed passing tests on its generated branch", async (t) => {
    const f = await fixture(t);
    const draft = await f.service.create({
        requestId: randomUUID(), projectId: f.project.id, title: "Тесты для среднего",
        type: "tests", readableBranch: true, useAi: false
    });
    const task = await f.service.confirm(draft.id, {
        title: draft.title, description: draft.description, draftRevision: draft.draftRevision, branchSlug: "test-average"
    });
    const { branch } = task;
    assert.equal(branch, `test/test-average-${task.id.slice(0, 8)}`);
    const source = await readFile(path.join(demoDir, "average.cjs"), "utf8");
    const baseline = await readFile(path.join(demoDir, "average.cases.json"), "utf8");
    const checker = await readFile(path.join(demoDir, "check.cjs"), "utf8");
    let remoteChecker = checker;
    let response = suggested;
    let missingFixture = false;
    let head = sha;
    let writes = 0;
    let generated = 0;
    let commitContent;
    let commitMessage;
    let loseResponse = false;
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...forRepository(project),
        async getRef(ref) { assert.equal(ref, branch); return head; },
        async readFilesAtCommit(directory, files, ref) {
            assert.equal(ref, head);
            assert.equal(directory, demoRepositoryDir);
            if (missingFixture) throw new AppError(409, "test_files_missing", "Файл отсутствует.");
            if (files.length === 1) {
                assert.deepEqual(files, ["average.cases.json"]);
                return [commitContent || baseline];
            }
            assert.deepEqual(files, ["average.cjs", "average.cases.json", "check.cjs"]);
            return [source, commitContent || baseline, remoteChecker];
        },
        async commitFileOnBranch(input) {
            assert.equal(input.parent, sha);
            assert.equal(input.branch, branch);
            assert.equal(input.path, selectedFiles[1]);
            assert.deepEqual(JSON.parse(input.content), passed);
            writes++;
            head = "b".repeat(40);
            commitContent = input.content;
            commitMessage = input.message;
            if (loseResponse) throw new Error("Response lost");
            return head;
        },
        async isTestProposalCommit(ref, parent, message) {
            return ref === "b".repeat(40) && parent === sha && message === commitMessage;
        }
    });
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: async (_, context) => {
        generated++;
        assert.deepEqual(context.testProposal.source, { path: selectedFiles[0], code: source });
        return response;
    } });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => app.close());
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const post = (operation, body, requestOrigin = origin) => fetch(`${origin}/api/tasks/${task.id}/test-assistant/${operation}`, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: requestOrigin },
        body: JSON.stringify({ projectId: task.projectId, ...body })
    });
    const preview = (files = selectedFiles) => post("preview", { files });
    const decide = (id, action) => post("decide", { id, action });
    const current = async () => (await (await fetch(`${origin}/api/tasks/${task.id}/test-assistant/proposal?projectId=${task.projectId}`)).json()).proposal;

    assert.equal((await post("preview", { files: selectedFiles }, "https://foreign.example")).status, 403);
    assert.equal((await post("preview", { files: selectedFiles, projectId: "foreign" })).status, 404);
    assert.equal((await preview([selectedFiles[0], "../other.cjs"])).status, 400);
    missingFixture = true;
    const missing = await preview();
    assert.equal(missing.status, 409);
    assert.match((await missing.json()).error.message, /examples\/ai-test-demo/u);
    missingFixture = false;
    remoteChecker = "// Changed test runner";
    const changedChecker = await preview();
    assert.equal(changedChecker.status, 409);
    assert.equal((await changedChecker.json()).error.code, "test_source");
    remoteChecker = checker;
    assert.equal(generated, 0);
    response = { ...suggested, path: "../other.cjs" };
    assert.equal((await preview()).status, 502);
    response = suggested;
    commitContent = JSON.stringify(failed);
    const broken = await (await preview()).json();
    assert.equal(broken.check.status, "failed");
    assert.match(broken.check.output, /Неверное ожидание/u);
    assert.deepEqual(broken.check.failures, [{ name: "Неверное ожидание", values: [2, 4], expected: 2, actual: 3 }]);
    assert.equal((await decide(broken.id, "apply")).status, 409);

    commitContent = undefined;
    const rejected = await (await preview()).json();
    assert.deepEqual(await current(), rejected);
    assert.equal(rejected.head, sha);
    assert.equal(rejected.check.status, "passed");
    assert.match(rejected.diff, /^--- a\/examples\/ai-test-demo\/average\.cases\.json\n\+\+\+ b\//u);
    assert.equal(writes, 0);
    assert.deepEqual(await (await decide(rejected.id, "discard")).json(), { discarded: true });
    assert.equal(await current(), null);
    assert.equal((await decide(rejected.id, "apply")).status, 409);
    assert.equal(writes, 0);

    const pending = await (await preview()).json();
    head = "c".repeat(40);
    const stale = await decide(pending.id, "apply");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, "test_branch_changed");
    assert.equal(await current(), null);
    assert.equal(writes, 0);

    head = sha;
    const toApply = await (await preview()).json();
    loseResponse = true;
    const lost = await decide(toApply.id, "apply");
    assert.equal(lost.status, 409);
    assert.equal((await lost.json()).error.code, "test_commit_unknown");
    assert.equal((await current()).applyUncertain, true);
    const discardAfterWrite = await decide(toApply.id, "discard");
    assert.equal(discardAfterWrite.status, 409);
    assert.equal((await discardAfterWrite.json()).error.code, "test_commit_unknown");
    assert.equal((await preview()).status, 409);
    const confirmed = await (await decide(toApply.id, "apply")).json();
    assert.deepEqual(confirmed, { commit: { oid: head, url: `https://github.com/${f.project.fullName}/commit/${head}` } });
    assert.deepEqual(await (await decide(toApply.id, "apply")).json(), confirmed);
    assert.deepEqual((await current()).commit, confirmed.commit);
    assert.equal(writes, 1);
    assert.deepEqual(f.store.list(), [task]);
});

test("GitHub reads only ordinary blobs in the exact commit tree for the test proposal", async () => {
    const [root, examples, demo, cases] = ["b", "c", "d", "e"].map((char) => char.repeat(40));
    const calls = [];
    let mode = "120000";
    let hasRunner = false;
    const tree = (oid, entries) => ({ sha: oid, truncated: false, tree: entries });
    const subdir = (name, oid) => ({ path: name, mode: "040000", type: "tree", sha: oid });
    const github = new GitHubClient({ owner: "example", repo: "test" }, {
        fetchFn: async (url) => {
            const address = new URL(url);
            const route = address.pathname.replace("/repos/example/test", "");
            calls.push(route);
            const entries = [{ path: "average.cases.json", mode, type: "blob", sha: cases, size: 2 }];
            if (hasRunner) entries.push({ ...entries[0], path: "check.cjs" });
            if (route === `/git/trees/${root}` && address.searchParams.get("recursive") === "1") {
                return Response.json({ ...tree(root, [
                    subdir("examples", examples),
                    { ...entries[0], path: "examples/ai-test-demo/average.cases.json" },
                    { ...entries[0], path: "docs/link.md", mode: "120000" }
                ]), truncated: true });
            }
            const responses = {
                [`/git/commits/${sha}`]: { sha, tree: { sha: root } },
                [`/git/trees/${root}`]: tree(root, [subdir("examples", examples)]),
                [`/git/trees/${examples}`]: tree(examples, [subdir("ai-test-demo", demo)]),
                [`/git/trees/${demo}`]: tree(demo, entries),
                [`/git/blobs/${cases}`]: { sha: cases, encoding: "base64", content: "e30=" }
            };
            assert.ok(responses[route]);
            return Response.json(responses[route]);
        }
    });
    github.installationToken = async (scope) => { assert.equal(scope, "read"); return "fake-token"; };
    await assert.rejects(github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json"], sha), { code: "test_file" });
    mode = "100644";
    await assert.rejects(github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json", "check.cjs"], sha), { code: "test_files_missing" });
    assert.equal(calls.some((route) => route.includes("/blobs/")), false);
    assert.deepEqual(await github.listFilePathsAtCommit(sha), { paths: ["examples/ai-test-demo/average.cases.json"], complete: false });
    assert.deepEqual(await github.readFilesAtCommit("new/docs", ["guide.md"], sha, { optional: ["guide.md"] }), [null]);
    assert.deepEqual(await github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json", "README.md"], sha, { optional: ["README.md"] }), ["{}", null]);
    hasRunner = true;
    assert.deepEqual(await github.readFilesAtCommit(demoRepositoryDir, ["average.cases.json", "check.cjs"], sha), ["{}", "{}"]);
});

test("documentation checks examples and changes only the README after confirmation", async (t) => {
    const f = await fixture(t);
    const task = await f.store.put({
        id: randomUUID(), title: "Обновить документацию", description: "Показать работу функции average",
        projectId: f.project.id, repositoryId: f.project.repositoryId, installationId: f.project.installationId,
        baseBranch: "main", branch: "docs/average-example", state: "branch_created", column: "todo"
    });
    const source = await readFile(path.join(demoDir, "average.cjs"), "utf8");
    const initial = "# Описание проекта\n\n<!-- task-manager:average:start -->\nСтарый текст\n<!-- task-manager:average:end -->\n\nСсылки на проект.\n";
    let remoteReadme = initial;
    let response = { cases: [failed.cases[0], passed.cases[1]] };
    let head = sha;
    const writes = [];
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...forRepository(project),
        async getRef(ref) { assert.equal(ref, task.branch); return head; },
        async readFilesAtCommit(directory, files, ref, options) {
            assert.equal(directory, demoRepositoryDir);
            assert.equal(ref, head);
            assert.deepEqual(files, ["average.cjs", documentationName]);
            assert.deepEqual(options.optional, [documentationName]);
            return [source, remoteReadme];
        },
        async isTestProposalCommit() { return false; },
        async commitFileOnBranch(input) {
            writes.push(input);
            remoteReadme = input.content;
            head = "b".repeat(40);
            return head;
        }
    });
    const assistant = new TestAssistant(f.service, f.projects, async (_, { documentationProposal }) => {
        assert.deepEqual(documentationProposal.source, { path: selectedFiles[0], code: source });
        return response;
    });
    const scope = { projectId: f.project.id, mode: "documentation" };
    const preview = (files = documentationFiles) => assistant.preview(task.id, { ...scope, files });
    const decide = (id, action) => assistant.decide(task.id, { ...scope, id, action });

    await assert.rejects(preview([selectedFiles[0], "../README.md"]), { code: "documentation_paths" });
    const wrong = await preview();
    assert.equal(wrong.check.status, "failed");
    await assert.rejects(decide(wrong.id, "apply"), { code: "test_not_verified" });
    assert.deepEqual(await decide(wrong.id, "discard"), { discarded: true });
    assert.equal(remoteReadme, initial);

    response = passed;
    const ready = await preview();
    assert.equal(ready.check.status, "passed");
    assert.match(ready.check.output, /Аргумент null вызывает TypeError/u);
    assert.match(ready.diff, /average\(\[2,4\]\); \/\/ 3/u);
    assert.equal(await assistant.current(task.id, f.project.id), null);
    assert.deepEqual(await assistant.current(task.id, f.project.id, "documentation"), ready);
    head = "c".repeat(40);
    await assert.rejects(decide(ready.id, "apply"), { code: "test_branch_changed" });
    assert.equal(writes.length, 0);

    const next = await preview();
    const commit = await decide(next.id, "apply");
    assert.deepEqual(await decide(next.id, "apply"), commit);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].branch, task.branch);
    assert.equal(writes[0].parent, "c".repeat(40));
    assert.equal(writes[0].path, documentationFiles[1]);
    assert.match(remoteReadme, /^# Описание проекта\n\n<!-- task-manager:average:start -->/u);
    assert.match(remoteReadme, /<!-- task-manager:average:end -->\n\nСсылки на проект\.\n$/u);
    assert.doesNotMatch(remoteReadme, /Старый текст/u);

    remoteReadme = null;
    const newFile = await preview();
    assert.match(newFile.diff, /^--- \/dev\/null\n\+\+\+ b\/examples\/ai-test-demo\/README\.md/u);
    assert.equal(writes.length, 1);
});

test("documentation follows the chosen source and target paths at the checked commit", async (t) => {
    const f = await fixture(t);
    const sourceFile = "src/export.js";
    const targetFile = "docs/export.md";
    const task = await f.store.put({
        id: randomUUID(), title: "Документация average", description: "Опиши функцию среднего.", projectId: f.project.id,
        repositoryId: f.project.repositoryId, installationId: f.project.installationId,
        baseBranch: "main", branch: "docs/export", state: "branch_created", column: "todo"
    });
    const source = 'export function exportCsv(rows) { return rows.join("\\n"); }\n';
    const existing = "# Экспорт\n\nТекущая инструкция и пример average([2,4]).\n";
    let target = existing;
    let head = sha;
    let message;
    const writes = [];
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...forRepository(project),
        async getRef(branch) { assert.equal(branch, task.branch); return head; },
        async listFilePathsAtCommit(commit) {
            assert.equal(commit, head);
            return { paths: [sourceFile, targetFile, ".env", "README.md"], complete: true };
        },
        async readFilesAtCommit(directory, names, commit) {
            assert.equal(commit, head);
            if (directory === "src") {
                assert.deepEqual(names, ["export.js"]);
                return [source];
            }
            assert.equal(directory, "docs");
            assert.deepEqual(names, ["export.md"]);
            return [target];
        },
        async commitFileOnBranch(write) {
            assert.equal(write.parent, head);
            assert.equal(write.branch, task.branch);
            assert.equal(write.path, targetFile);
            writes.push(write);
            head = "b".repeat(40);
            message = write.message;
            target = write.content;
            throw new Error("Ответ потерян после записи");
        },
        async isTestProposalCommit(commit, parent, expected) {
            return commit === "b".repeat(40) && parent === "c".repeat(40) && expected === message;
        }
    });
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: async (_, { referenceProposal }) => {
        assert.deepEqual(referenceProposal, { source: { path: sourceFile, code: source } });
        return { summary: "Соединяет строки экспорта.", inputs: "Массив строк.", result: "Текст CSV.", errors: "", example: 'import { exportCsv } from "./src/export.js";\nexportCsv(["A", "B"]);' };
    } });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => app.close());
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const endpoint = `${origin}/api/tasks/${task.id}/test-assistant/`;
    const post = (operation, body) => fetch(endpoint + operation, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ projectId: f.project.id, mode: "documentation", ...body })
    });
    const catalog = await (await fetch(endpoint + "files?projectId=" + f.project.id)).json();
    assert.deepEqual(catalog, { sources: [sourceFile], documents: [targetFile, "README.md"], complete: true });
    assert.equal((await fetch(endpoint + "files?projectId=other")).status, 404);
    assert.equal((await post("preview", { files: [sourceFile, "docs/../README.md"] })).status, 400);
    assert.equal((await post("preview", { files: [sourceFile, "docs/export.js"] })).status, 400);

    const preview = async () => {
        const response = await post("preview", { files: [sourceFile, targetFile] });
        assert.equal(response.status, 200);
        return response.json();
    };
    const first = await preview();
    assert.equal(first.file, targetFile);
    assert.equal(first.source, sourceFile);
    assert.match(first.diff, /\+\+\+ b\/docs\/export\.md/u);
    assert.match(first.check.output, /не запускались/u);
    assert.equal(writes.length, 0);
    head = "c".repeat(40);
    const stale = await post("decide", { id: first.id, action: "apply" });
    assert.equal((await stale.json()).error.code, "test_branch_changed");
    assert.equal(writes.length, 0);

    const second = await preview();
    const interrupted = await post("decide", { id: second.id, action: "apply" });
    assert.equal((await interrupted.json()).error.code, "test_commit_unknown");
    const recovery = await (await post("decide", { id: second.id, action: "apply" })).json();
    assert.equal(recovery.commit.oid, head);
    assert.equal(writes.length, 1);
    assert.ok(target.startsWith(existing));
    assert.match(target, /Соединяет строки экспорта\./u);

    target = null;
    assert.match((await preview()).diff, /^--- \/dev\/null\n\+\+\+ b\/docs\/export\.md/u);
    assert.equal(writes.length, 1);
});

test("documentation retries null placeholders once and refuses a repeated invalid proposal", async (t) => {
    const f = await fixture(t);
    const task = await f.store.put({ id: randomUUID(), title: "Документировать поиск привычек", projectId: f.project.id,
        repositoryId: f.project.repositoryId, installationId: f.project.installationId,
        baseBranch: "main", branch: "docs/habits", state: "branch_created", column: "todo" });
    const sourceFile = "src/habits.js";
    const targetFile = "docs/habits.md";
    const code = "export function findHabit(habits, id) { return habits.find(item => item.id === id) ?? null; }";
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...forRepository(project),
        async getRef() { return sha; },
        async readFilesAtCommit(directory) { return directory === "src" ? [code] : ["# Привычки\n"]; },
        async commitFileOnBranch() { assert.fail("A preview must not write documentation"); }
    });
    const bad = { summary: "Ищет привычку.", inputs: "null", result: "NULL", errors: null, example: "" };
    const good = { summary: "Ищет привычку.", inputs: "Список привычек и идентификатор.", result: "Возвращает найденную привычку или null.", errors: "", example: "" };
    const contexts = [];
    let responses = [bad, bad];
    const assistant = new TestAssistant(f.service, f.projects, async (_, { referenceProposal }) => {
        contexts.push(referenceProposal);
        return responses.shift();
    });
    const scope = { projectId: f.project.id, mode: "documentation", files: [sourceFile, targetFile] };
    const preview = () => assistant.preview(task.id, scope);
    await assert.rejects(preview(), { code: "documentation_placeholder" });
    assert.equal(await assistant.current(task.id, f.project.id, "documentation"), null);
    const source = { path: sourceFile, code };
    assert.deepEqual(contexts, [{ source }, { source, retry: "documentation_placeholder" }]);

    responses = [bad, good];
    const ready = await preview();
    assert.equal(ready.check.status, "passed");
    assert.match(ready.diff, /Список привычек и идентификатор/u);
    assert.match(ready.diff, /Возвращает найденную привычку или null\./u);
    assert.doesNotMatch(ready.diff, /\*\*Ошибки\./u);
    assert.deepEqual(contexts.slice(2), [{ source }, { source, retry: "documentation_placeholder" }]);
});

test("documentation retries a standalone module example with a missing or incorrect import", async (t) => {
    const f = await fixture(t);
    const task = await f.store.put({ id: randomUUID(), title: "Документировать привычки", projectId: f.project.id,
        repositoryId: f.project.repositoryId, installationId: f.project.installationId,
        baseBranch: "main", branch: "docs/habits", state: "branch_created", column: "todo" });
    const sourceFile = "src/habits.js";
    const code = "class HabitTracker {}\nmodule.exports = { HabitTracker };";
    const source = { path: sourceFile, code };
    const forRepository = f.github.forRepository.bind(f.github);
    f.github.forRepository = (project) => ({
        ...forRepository(project),
        async getRef() { return sha; },
        async readFilesAtCommit(directory) { return directory === "src" ? [code] : [null]; },
        async commitFileOnBranch() { assert.fail("A preview must not write documentation"); }
    });
    const proposal = { summary: "Хранит привычки.", inputs: "", result: "", errors: "", example: "const tracker = new HabitTracker();" };
    const wrong = { ...proposal, example: 'const { HabitTracker } = require("./src/other.js");\n' + proposal.example };
    const good = { ...proposal, example: 'const { HabitTracker } = require("./src/habits.js");\n' + proposal.example };
    const objectAsConstructor = { ...proposal,
        example: 'const HabitTracker = require("./src/habits.js");\n' + proposal.example };
    const namespace = { ...proposal,
        example: 'const api = require("./src/habits.js");\nconst tracker = new api.HabitTracker();' };
    const contexts = [];
    let responses = [proposal, wrong];
    const assistant = new TestAssistant(f.service, f.projects, async (_, { referenceProposal }) => {
        contexts.push(referenceProposal);
        return responses.shift();
    });
    const scope = { projectId: f.project.id, mode: "documentation", files: [sourceFile, "docs/habits.md"] };
    const preview = () => assistant.preview(task.id, scope);
    await assert.rejects(preview(), { code: "documentation_example_import" });
    assert.equal(await assistant.current(task.id, f.project.id, "documentation"), null);
    assert.deepEqual(contexts, [{ source }, { source, retry: "documentation_example_import" }]);

    responses = [objectAsConstructor, objectAsConstructor];
    await assert.rejects(preview(), { code: "documentation_example_import", message: /весь объект module.exports/u });
    assert.equal(await assistant.current(task.id, f.project.id, "documentation"), null);

    responses = [objectAsConstructor, good];
    const result = await preview();
    assert.match(result.diff, /Пример из корня репозитория/u);
    assert.match(result.diff, /require\("\.\/src\/habits\.js"\)/u);
    assert.equal(result.check.status, "passed");
    assert.match(result.check.output, /не запускались/u);

    responses = [namespace];
    assert.match((await preview()).diff, /new api\.HabitTracker/u);
    responses = [{ ...proposal, example: 'const Tracker = require("./src/habits.js")["HabitTracker"];\nnew Tracker();' }];
    assert.match((await preview()).diff, /new Tracker/u);
});

test("test runner reports timeout without waiting indefinitely", async () => {
    const result = await runTestProposal(JSON.stringify(passed), 1);
    assert.equal(result.status, "timeout");
});

test("the proposal diff includes changed lines and nearby context", () => {
    const before = "Вступление\nСтрока 2\nСтрока 3\nСтрока 4\nСтарый текст\nСтрока 6\nСтрока 7\nСтрока 8\nЗаключение\n";
    const after = before.replace("Старый текст", "Новый текст");
    const diff = proposalDiff("README.md", before, after);
    assert.match(diff, /@@ -2,7 \+2,7 @@\n/u);
    assert.doesNotMatch(diff, /Вступление|Заключение/u);
    assert.match(diff, /-Старый текст\n\+Новый текст/u);
});

test("GitHub test commit writes exactly one file and requires the verified branch HEAD", async () => {
    const next = "b".repeat(40);
    const github = new GitHubClient({ owner: "example", repo: "test" }, {
        fetchFn: async (url, request) => {
            assert.equal(url, "https://api.github.com/graphql");
            assert.equal(request.method, "POST");
            const { variables: { input } } = JSON.parse(request.body);
            assert.deepEqual(input.branch, { repositoryNameWithOwner: "example/test", branchName: "chore/test-average" });
            assert.equal(input.expectedHeadOid, sha);
            assert.deepEqual(input.fileChanges, { additions: [{ path: selectedFiles[1], contents: Buffer.from("sample").toString("base64") }] });
            return Response.json({ data: { createCommitOnBranch: { commit: { oid: next } } } });
        }
    });
    github.installationToken = async () => "fake-token";
    assert.equal(await github.commitFileOnBranch({ branch: "chore/test-average", parent: sha, path: selectedFiles[1], content: "sample", message: "Tests" }), next);
});
