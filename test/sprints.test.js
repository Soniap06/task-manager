const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createApp } = require("../server");
const { TaskStore } = require("../lib/store");
const { ProjectService } = require("../lib/projects");
const { SprintService } = require("../lib/sprints");
const { fixture } = require("./helpers");

test("sprints persist by project, save separate participant hours and reject invalid or stale edits", async (t) => {
    const f = await fixture(t);
    const other = await f.projects.connect({ repositoryId: 202 });
    const ownCard = await f.store.put({ id: randomUUID(), requestId: randomUUID(), projectId: f.project.id });
    const foreignCard = await f.store.put({ id: randomUUID(), requestId: randomUUID(), projectId: other.id });
    f.config.auth = { username: "team", password: "test-password", secret: "s".repeat(32) };
    f.github.listRepositories = async () => assert.fail("Sprint called GitHub");
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: () => assert.fail("Sprint called LLM") });

    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(async () => { if (app.server.listening) await app.close(); });
    const origin = "http://127.0.0.1:" + app.server.address().port;
    let session;
    const request = (path, options = {}) => fetch(origin + path, {
        method: options.method,
        headers: {
            "Content-Type": "application/json",
            ...(session ? { Cookie: session } : {}),
            ...(options.origin ? { Origin: options.origin } : {})
        },
        body: options.body && JSON.stringify(options.body)
    });
    const sprintPath = "/api/sprints";
    const list = (projectId) => request(sprintPath + "?projectId=" + projectId);
    const createSprint = (body, origin) => request(sprintPath, { method: "POST", body, origin });
    const input = {
        id: randomUUID(), projectId: f.project.id, name: "  Первый спринт  ",
        startDate: "2028-02-29", endDate: "2028-02-29", taskIds: [ownCard.id],
        availability: { karina: 6.5, sofia: 0 }
    };
    assert.equal((await list(f.project.id)).status, 401);
    const login = await request("/api/auth/login", { method: "POST", body: { username: "team", password: "test-password" } });
    assert.equal(login.status, 200);
    session = login.headers.get("set-cookie").split(";")[0];
    const employeeCapacity = async () => (await (await request("/api/employees/karina")).json()).capacity;
    const capacityBefore = await employeeCapacity();
    assert.deepEqual(await (await list(f.project.id)).json(), { sprints: [] });
    assert.equal((await createSprint(input, "https://elsewhere.example")).status, 403);
    assert.equal((await createSprint({ ...input, projectId: randomUUID() })).status, 404);
    for (const invalid of [
        { startDate: "2027-02-29" },
        { endDate: "2028-02-28" },
        { endDate: "2028-2-29" },
        { name: " " },
        { taskIds: [foreignCard.id] },
        { taskIds: [ownCard.id, ownCard.id] },
        { availability: [] },
        { availability: { karina: -1 } },
        { availability: { karina: 2.25 } },
        { availability: { karina: "8" } },
        { availability: { karina: null } },
        { availability: { [randomUUID()]: 8 } }
    ]) {
        assert.equal((await createSprint({ ...input, ...invalid })).status, 400);
    }
    assert.deepEqual(await (await list(f.project.id)).json(), { sprints: [] });

    const responses = await Promise.all([createSprint(input), createSprint(input)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 201]);
    const { sprint } = await responses[0].json();
    assert.deepEqual(sprint, { ...input, name: "Первый спринт", revision: 0 });
    assert.deepEqual(await (await list(other.id)).json(), { sprints: [] });

    const update = (body) => request(sprintPath + "/" + sprint.id, { method: "PATCH", body });
    const { availability: initialAvailability, ...basicFields } = input;
    const patch = { ...basicFields, expectedRevision: 0, name: "Обновлённый спринт", taskIds: [] };
    assert.equal((await update({ ...patch, projectId: other.id })).status, 404);
    assert.equal((await update({ ...patch, taskIds: [foreignCard.id] })).status, 400);
    const edits = await Promise.all([update(patch), update({ ...patch, name: "Параллельное изменение" })]);
    assert.deepEqual(edits.map(({ status }) => status).sort(), [200, 409]);
    const persisted = (await edits.find(({ status }) => status === 200).json()).sprint;
    assert.equal(persisted.revision, 1);
    assert.deepEqual(persisted.taskIds, []);
    assert.deepEqual(persisted.availability, initialAvailability);
    assert.equal((await createSprint(input)).status, 409);
    const changed = await update({ ...persisted, expectedRevision: 1, availability: { sofia: 9 } });
    assert.equal(changed.status, 200);
    const updatedSprint = (await changed.json()).sprint;
    assert.deepEqual(updatedSprint.availability, { sofia: 9 });
    assert.equal(await employeeCapacity(), capacityBefore);

    const olderId = randomUUID();
    await f.store.change((document) => {
        document.sprints.push({ ...basicFields, id: olderId, name: "Спринт без часов", revision: 0 });
        return document;
    });
    const withoutAvailability = (await (await list(f.project.id)).json()).sprints.find(({ id }) => id === olderId);
    assert.deepEqual(withoutAvailability.availability, {});
    assert.deepEqual((await (await list(other.id)).json()).sprints, []);

    await f.projects.update(other.id, { archived: true });
    assert.equal((await createSprint({ ...input, id: randomUUID(), projectId: other.id, taskIds: [] })).status, 409);
    await app.close();

    const restarted = await new TaskStore(f.dir).open();
    try {
        const service = new SprintService(restarted, new ProjectService(restarted, f.github));
        assert.deepEqual(service.list(f.project.id).find(({ id }) => id === input.id), updatedSprint);
        assert.deepEqual(service.list(f.project.id).find(({ id }) => id === olderId).availability, {});
        assert.deepEqual(service.list(other.id), []);
        assert.equal(restarted.list().length, 2);
        assert.equal(f.github.creates, 0);
    } finally {
        await restarted.close();
    }
});

test("sprint recommendations use saved hours and groups, and concurrent confirmations cannot overbook", async (t) => {
    const f = await fixture(t);
    const addCard = (fields = {}) => f.store.put({
        id: randomUUID(), requestId: randomUUID(), projectId: f.project.id, confirmedAt: "2026-12-01",
        column: "todo", title: "Задача", estimatedHours: 3, requiredGroups: ["backend"],
        requiredTechnologies: ["Node.js"], ...fields
    });
    const [first, second, assigned, done, outside] = await Promise.all([
        addCard(), addCard(), addCard({ assigneeId: "sofia" }),
        addCard({ assigneeId: "karina", column: "done", estimatedHours: 99 }),
        addCard({ assigneeId: "karina", estimatedHours: 99 })
    ]);
    const app = await createApp({ config: f.config, store: f.store, github: f.github, generate: () => assert.fail("Sprint assignment called LLM") });
    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    t.after(() => app.close());
    const origin = "http://127.0.0.1:" + app.server.address().port;
    const send = (path, body, method = "POST") => fetch(origin + path, {
        method, headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body)
    });
    const json = async (response, status) => {
        assert.equal(response.status, status);
        return response.json();
    };
    for (const [id, stack] of [["karina", []], ["sofia", ["Node.js"]]]) {
        const response = await send("/api/employees/" + id, { groups: ["backend"], stack, capacity: 0 }, "PATCH");
        assert.equal(response.status, 200);
    }
    const sprintId = randomUUID();
    const config = {
        id: sprintId, projectId: f.project.id, name: "Спринт",
        startDate: "2026-12-01", endDate: "2026-12-07",
        taskIds: [first.id, second.id, assigned.id, done.id],
        availability: { karina: 5.5, sofia: 6.5 }
    };
    await json(await send("/api/sprints", config), 201);
    const context = { sprintId, sprintRevision: 0, expectedRevision: 0 };
    const preview = (task, fields = {}) => send(`/api/tasks/${task.id}/assignment-preview`, {
        projectId: f.project.id, ...context, ...fields
    });
    const before = f.store.list();
    const plan = (fields = {}) => send("/api/sprints/plan-preview", { projectId: f.project.id, ...context, ...fields });
    const initialPlan = await json(await plan(), 200);
    assert.deepEqual(initialPlan.rows.map(({ id, assigneeId }) => [id, assigneeId]), [[first.id, "karina"], [second.id, "sofia"]]);
    const revisedPlan = await json(await plan({ choices: { [first.id]: "sofia" } }), 200);
    assert.deepEqual(revisedPlan.rows.map(({ assigneeId }) => assigneeId), ["sofia", "karina"]);
    const conflictPlan = await json(await plan({ choices: { [first.id]: "sofia", [second.id]: "sofia" } }), 200);
    assert.deepEqual(conflictPlan.rows.map(({ assigneeId, conflict }) => [assigneeId, conflict]), [["sofia", false], [null, true]]);
    assert.match(conflictPlan.rows[1].issue, /Недостаточно.*часов/);
    const drafts = ["Обработать запрос", "Написать тесты", "Обновить API"].map((title) => ({
        title, description: "Проверить " + title, estimatedHours: 3, requiredGroups: ["backend"]
    }));
    const draftPlan = await json(await plan({ drafts }), 200);
    assert.deepEqual(draftPlan.rows.map(({ assigneeId }) => assigneeId), ["karina", "sofia", null]);
    assert.deepEqual(draftPlan.loads.filter(({ capacity }) => capacity !== null).map(({ availableHours }) => availableHours).sort(), [0.5, 2.5]);
    assert.match(draftPlan.rows[2].issue, /Нет исполнителя/);
    assert.equal((await json(await plan({ drafts: [{ ...drafts[0], estimatedHours: -1 }] }), 400)).error.code, "task_hours");
    assert.equal((await json(await plan({ choices: { [outside.id]: "karina" } }), 409)).error.code, "sprint_plan_changed");
    assert.equal((await json(await plan({ sprintRevision: 1 }), 409)).error.code, "sprint_changed");
    assert.equal((await json(await plan({ projectId: randomUUID() }), 404)).error.code, "project_not_found");
    assert.equal((await fetch(origin + "/api/sprints/plan-preview", {
        method: "POST", headers: { Origin: "https://other.example", "Content-Type": "application/json" }, body: "{}"
    })).status, 403);
    assert.deepEqual(f.store.list(), before);
    const recommendation = await json(await preview(first), 200);
    assert.equal(recommendation.recommendedId, "karina");
    const [karina, sofia] = recommendation.candidates;
    assert.deepEqual([karina.employeeId, karina.availableHours, sofia.employeeId, sofia.availableHours], ["karina", 5.5, "sofia", 3.5]);
    assert.deepEqual(sofia.matchingTechnologies, ["Node.js"]);
    assert.equal((await json(await preview(first, { requiredGroups: ["design"] }), 200)).recommendedId, null);
    assert.equal((await json(await preview(done), 200)).recommendedId, null);
    assert.equal((await json(await preview(outside), 409)).error.code, "sprint_changed");
    assert.equal((await json(await preview(first, { sprintRevision: 1 }), 409)).error.code, "sprint_changed");
    assert.deepEqual(f.store.list(), before);
    const confirm = (task, fields = {}) => send("/api/tasks/" + task.id, {
        ...context, assigneeId: "karina", assignmentMode: "recommended", ...fields
    }, "PATCH");
    assert.equal((await json(await confirm(first, { assignmentMode: undefined }), 400)).error.code, "assignment_mode");
    const results = await Promise.all([confirm(first), confirm(second)]);
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
    assert.equal((await results.find((response) => response.status === 409).json()).error.code, "assignment_changed");
    assert.equal(f.store.list().filter((task) => [first.id, second.id].includes(task.id) && task.assigneeId === "karina").length, 1);

    await json(await send("/api/sprints/" + sprintId, { ...config, expectedRevision: 0, availability: { karina: 0 } }, "PATCH"), 200);
    const waiting = f.store.list().find((task) => [first.id, second.id].includes(task.id) && !task.assigneeId);
    assert.equal((await json(await confirm(waiting), 409)).error.code, "sprint_changed");
    const updated = await json(await preview(waiting, { sprintRevision: 1 }), 200);
    assert.equal(updated.recommendedId, null);
    assert.equal(updated.candidates.find((candidate) => candidate.employeeId === "karina").capacity, 0);
    assert.equal(updated.candidates.find((candidate) => candidate.employeeId === "sofia").capacity, null);
    assert.equal(f.github.creates, 0);
});
