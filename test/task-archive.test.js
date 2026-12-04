const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { TaskStore } = require("../lib/store");
const { createApp } = require("../server");
const { fixture, createConfirmed } = require("./helpers");

test("archiving is project-scoped, reversible and preserves the card and its sprint", async (t) => {
    const f = await fixture(t);
    const { id: projectId } = f.project;
    const other = await f.projects.connect({ repositoryId: 202 });
    const createInput = { projectId, requestId: randomUUID(), title: "Тест архива", useAi: false, assigneeId: "karina" };
    const confirmed = await createConfirmed(f.service, createInput);
    const original = await f.store.put({
        ...confirmed, column: "review", assigneeId: "karina", estimatedHours: 3, requiredGroups: ["backend"],
        pullRequest: { status: "created", number: 42, url: "https://github.com/example/test/pull/42" }
    });
    const app = await createApp({ config: f.config, store: f.store, github: f.github });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => { if (app.server.listening) return app.close(); });
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const send = (path, body, method = "POST", requestOrigin = origin) => fetch(origin + path, {
        method, headers: { "Content-Type": "application/json", Origin: requestOrigin }, body: JSON.stringify(body)
    });
    const json = async (response, status) => {
        const body = await response.json();
        assert.equal(response.status, status, JSON.stringify(body));
        return body;
    };
    const list = async (id, archived = false) => (await json(await fetch(
        origin + `/api/tasks?projectId=${id}&archived=${archived}`
    ), 200)).tasks;
    const path = `/api/tasks/${original.id}`;
    const archive = (body, requestOrigin) => send(path + "/archive", { projectId, archived: true, expectedRevision: 0, ...body }, "POST", requestOrigin);
    const sprint = {
        id: randomUUID(), projectId, name: "Проверка", startDate: "2026-12-01", endDate: "2026-12-07",
        taskIds: [original.id], availability: { karina: 6 }
    };
    await json(await send("/api/sprints", sprint), 201);
    const assignedHours = async () => (await json(await fetch(origin + "/api/workloads"), 200))
        .workloads.find(({ employeeId }) => employeeId === "karina").assignedHours;
    assert.equal(await assignedHours(), 3);
    assert.equal((await archive({ projectId: other.id })).status, 404);
    assert.equal((await archive({ archived: "true" })).status, 400);
    assert.equal((await archive({}, "https://another.example")).status, 403);
    assert.deepEqual(await list(projectId, true), []);

    const saved = (await json(await archive(), 200)).task;
    assert.ok(Date.parse(saved.archivedAt));
    assert.equal(saved.editRevision, 1);
    assert.equal((await json(await archive(), 200)).task.archivedAt, saved.archivedAt);
    assert.deepEqual(await list(projectId), []);
    assert.deepEqual(await list(other.id, true), []);
    assert.deepEqual((await list(projectId, true)).map(({ id }) => id), [original.id]);
    assert.equal(await assignedHours(), 0);
    assert.equal((await json(await send(path + "/column", { column: "review" }), 409)).error.code, "task_archived");
    assert.equal((await json(await send(path, { expectedRevision: 1, title: "Обход архива" }, "PATCH"), 409)).error.code, "task_archived");
    assert.equal((await json(await send("/api/tasks", createInput), 200)).task.id, original.id);
    assert.deepEqual(await list(projectId), []);
    assert.deepEqual((await json(await send("/api/sprints/" + sprint.id, { ...sprint, expectedRevision: 0 }, "PATCH"), 200)).sprint.taskIds, [original.id]);

    const restoreInput = { archived: false, expectedRevision: 1 };
    assert.equal((await json(await archive({ archived: false }), 409)).error.code, "task_changed");
    const restored = (await json(await archive(restoreInput), 200)).task;
    assert.equal(restored.archivedAt, null);
    assert.equal(restored.editRevision, 2);
    assert.equal((await json(await archive(restoreInput), 200)).task.editRevision, 2);
    assert.deepEqual(await list(projectId, true), []);
    const [active] = await list(projectId);
    for (const field of ["id", "column", "title", "assigneeId", "estimatedHours", "branch", "pullRequest"]) {
        assert.deepEqual(active[field], original[field], field);
    }
    assert.equal(await assignedHours(), 3);
    assert.equal(f.github.creates, 1);
    assert.equal(f.github.pullRequestCreates, 0);

    await app.close();
    const store = await new TaskStore(f.dir).open();
    try {
        assert.deepEqual(store.list(), [restored]);
        assert.deepEqual(store.sprints()[0].taskIds, [original.id]);
    } finally { await store.close(); }
});
