const { AppError } = require("./errors");
const { validText } = require("./task-draft");
const { assignmentPreview, planningInput, workloads } = require("./planning");
const { limits } = require("../public/js/decomposition-draft");

function draftTasks(drafts) {
    if (!Array.isArray(drafts) || !drafts.length || drafts.length > limits.maxDraftTasks) {
        throw new AppError(400, "sprint_plan_tasks", "Добавьте от одной до восьми подзадач.");
    }
    const seen = new Set();
    return drafts.map((draft, index) => {
        if (!draft || !validText(draft.title, limits.title) || !validText(draft.description, limits.description)) {
            throw new AppError(400, "sprint_plan_tasks", `Заполните название и описание подзадачи №${index + 1}.`);
        }
        const title = draft.title.trim();
        const description = draft.description.trim();
        const key = JSON.stringify([title, description]).normalize("NFKC").toLowerCase();
        if (seen.has(key)) throw new AppError(400, "sprint_plan_tasks", "Уберите одинаковые подзадачи из черновика.");
        seen.add(key);
        return {
            id: `draft-${index}`, title, description,
            ...planningInput(draft)
        };
    });
}

function choicesFor(rows, choices, employees) {
    if (!choices || typeof choices !== "object" || Array.isArray(choices)) {
        throw new AppError(400, "sprint_plan_choices", "Передайте выбранных исполнителей по карточкам плана.");
    }
    const rowIds = new Set(rows.map(({ id }) => id));
    const people = new Set(employees.map(({ id }) => id));
    const entries = Object.entries(choices);
    if (entries.some(([id]) => !rowIds.has(id))) {
        throw new AppError(409, "sprint_plan_changed", "Список карточек изменился. Откройте план заново.");
    }
    if (entries.some(([, id]) => id !== null && !people.has(id))) {
        throw new AppError(400, "sprint_plan_choices", "Выберите исполнителя из команды или оставьте карточку без исполнителя.");
    }
    return new Map(entries);
}

function buildSprintPlan(scheduled, availability, employees, { drafts, choices = {} }, overlapping = []) {
    const rows = drafts === undefined
        ? scheduled.filter((task) => (task.branch || task.confirmedAt) &&
            (task.column || task.status) !== "done" && !task.assigneeId)
        : draftTasks(drafts);
    const manual = choicesFor(rows, choices, employees);
    const placed = [...scheduled, ...overlapping];
    const results = new Map();
    const preview = (task, assignments) => assignmentPreview(task, {}, employees, assignments, { availability });

    function place(task, choice) {
        const result = preview(task, placed);
        const chosen = choice === undefined ? result.recommendedId : choice;
        const eligible = result.candidates.find((candidate) => candidate.employeeId === chosen && candidate.eligible);
        if (eligible) placed.push({ ...task, assigneeId: chosen });
        let issue = "";
        if (chosen && !eligible) issue = result.candidates.find((candidate) => candidate.employeeId === chosen).reasons[0];
        else if (!result.ready) issue = "Укажите оценку и группы компетенций.";
        else if (choice === undefined && !eligible) issue = "Нет исполнителя с нужными компетенциями и свободными часами.";
        results.set(task.id, { assigneeId: eligible ? chosen : null, issue, conflict: Boolean(chosen && !eligible) });
    }

    for (const task of rows) {
        if (manual.has(task.id)) place(task, manual.get(task.id));
    }
    const manualLoad = [...placed];
    for (const task of rows) {
        if (!manual.has(task.id)) place(task, undefined);
    }

    return {
        rows: rows.map((task) => {
            const candidates = preview(task, manualLoad).candidates.filter((candidate) => candidate.eligible)
                .map(({ employeeId, name }) => ({ employeeId, name }));
            return {
                id: task.id, title: task.title, description: task.description || "",
                estimatedHours: task.estimatedHours ?? null, requiredGroups: task.requiredGroups || [],
                ...results.get(task.id), candidates
            };
        }),
        loads: workloads(employees, placed, null, availability).map(({ employeeId, capacity, assignedHours, availableHours, unknownTasks, overloadHours }) => ({
            employeeId, capacity, assignedHours, availableHours, unknownTasks, overloadHours
        }))
    };
}

module.exports = { buildSprintPlan };
