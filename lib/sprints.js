const { AppError } = require("./errors");
const { buildSprintPlan } = require("./sprint-plan");

const sprintIdPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function isDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
    const date = new Date(value + "T00:00:00Z");
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function readAvailability(value, employees) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new AppError(400, "sprint_availability", "Передайте часы для участников спринта.");
    }
    const employeeIds = new Set(employees.map((employee) => employee.id));
    const entries = Object.entries(value);
    if (entries.some(([id]) => !employeeIds.has(id))) {
        throw new AppError(400, "sprint_employee", "Доступность можно указать только для сотрудников рабочего пространства.");
    }
    if (entries.some(([, hours]) => !Number.isFinite(hours) || hours < 0 || !Number.isSafeInteger(hours * 2))) {
        throw new AppError(400, "sprint_availability", "Укажите доступные часы с шагом 0,5 или оставьте поле пустым.");
    }
    return Object.fromEntries(entries);
}

function sameAvailability(left, right) {
    const entries = Object.entries(left);
    return entries.length === Object.keys(right).length &&
        entries.every(([id, hours]) => Object.hasOwn(right, id) && right[id] === hours);
}

class SprintService {
    constructor(store, projects, listEmployees) {
        this.store = store;
        this.projects = projects;
        this.listEmployees = listEmployees;
    }

    list(projectId) {
        if (!projectId) throw new AppError(400, "project_required", "Выберите проект.");
        this.projects.find(projectId);
        return this.store.sprints().filter((sprint) => sprint.projectId === projectId)
            .map((sprint) => ({ ...sprint, availability: sprint.availability ?? {} }))
            .sort((a, b) => b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name, "ru"));
    }

    currentSprint(projectId, { sprintId, sprintRevision }, document) {
        if (typeof sprintId !== "string" || !sprintIdPattern.test(sprintId) ||
            !Number.isSafeInteger(sprintRevision) || sprintRevision < 0) {
            throw new AppError(400, "sprint_revision", "Укажите спринт и его версию.");
        }
        const sprints = document ? document.sprints || [] : this.store.sprints();
        const sprint = sprints.find((item) => item.id === sprintId && item.projectId === projectId);
        if (!sprint) throw new AppError(404, "sprint_not_found", "Спринт не найден в этом проекте.");
        if (sprint.revision !== sprintRevision) {
            throw new AppError(409, "sprint_changed", "Спринт изменился. Откройте его заново.");
        }
        return sprint;
    }

    plannedTasks(sprint, tasks) {
        const selected = new Set(sprint.taskIds);
        return tasks.filter((task) => task.projectId === sprint.projectId && selected.has(task.id));
    }

    planningScope(task, context, document) {
        const tasks = document ? document.tasks : this.store.list();
        if (context.sprintId === undefined && context.sprintRevision === undefined) return { tasks };
        const sprint = this.currentSprint(task.projectId, context, document);
        if (!sprint.taskIds.includes(task.id)) {
            throw new AppError(409, "sprint_changed", "Карточка убрана из спринта. Откройте спринт заново.");
        }
        return { tasks: this.plannedTasks(sprint, tasks), availability: sprint.availability ?? {} };
    }

    previewPlan(input) {
        const project = this.projects.find(input.projectId);
        if (project.archived) throw new AppError(409, "project_archived", "Проект отключён.");
        const sprint = this.currentSprint(project.id, input);
        const scheduled = this.plannedTasks(sprint, this.store.list());
        return buildSprintPlan(scheduled, sprint.availability ?? {}, this.listEmployees(), input);
    }

    async save(input, updateId) {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
            throw new AppError(400, "body", "Ожидался JSON-объект.");
        }
        const { projectId, name, startDate, endDate, taskIds, expectedRevision } = input;
        const id = updateId || input.id;
        if (typeof projectId !== "string" || !projectId) throw new AppError(400, "project_required", "Выберите проект.");
        if (typeof id !== "string" || !sprintIdPattern.test(id)) throw new AppError(400, "sprint_id", "Не указан идентификатор спринта.");
        if (typeof name !== "string" || !name.trim() || name.trim().length > 120) {
            throw new AppError(400, "sprint_name", "Введите название спринта длиной до 120 символов.");
        }
        if (!isDate(startDate) || !isDate(endDate) || startDate > endDate) {
            throw new AppError(400, "sprint_dates", "Укажите даты начала и конца. Конец должен быть в день начала или позже.");
        }
        if (!Array.isArray(taskIds) || taskIds.some((taskId) => typeof taskId !== "string") ||
            new Set(taskIds).size !== taskIds.length) {
            throw new AppError(400, "sprint_tasks", "Укажите список карточек спринта без повторов.");
        }
        if (updateId && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
            throw new AppError(400, "sprint_revision", "Передайте версию спринта.");
        }

        const selection = [...taskIds].sort();
        const fields = { id, projectId, name: name.trim(), startDate, endDate, taskIds: selection };
        let outcome;
        await this.store.change((document) => {
            if (this.projects.find(projectId).archived) {
                throw new AppError(409, "project_archived", "Проект отключён.");
            }
            const sprints = document.sprints ||= [];
            const index = sprints.findIndex((sprint) => sprint.id === id);
            const previous = sprints[index];
            if (updateId && (!previous || previous.projectId !== projectId)) {
                throw new AppError(404, "sprint_not_found", "Спринт не найден в этом проекте.");
            }
            const previousAvailability = previous?.availability ?? {};
            const availability = Object.hasOwn(input, "availability")
                ? readAvailability(input.availability, this.listEmployees())
                : updateId ? previousAvailability : {};
            if (!updateId && previous) {
                if (previous.projectId !== projectId || previous.name !== fields.name || previous.startDate !== startDate ||
                    previous.endDate !== endDate || previous.taskIds.length !== selection.length ||
                    previous.taskIds.some((taskId, position) => taskId !== selection[position]) ||
                    !sameAvailability(availability, previousAvailability)) {
                    throw new AppError(409, "sprint_exists", "Спринт с этим идентификатором уже сохранён. Откройте список заново.");
                }
                outcome = { sprint: { ...previous, availability: previousAvailability }, created: false };
                return document;
            }
            if (updateId && previous.revision !== expectedRevision) {
                throw new AppError(409, "sprint_changed", "Спринт изменился в другой вкладке. Откройте список заново.");
            }
            const projectTasks = new Set(document.tasks.filter((task) => task.projectId === projectId).map((task) => task.id));
            if (selection.some((taskId) => !projectTasks.has(taskId))) {
                throw new AppError(400, "sprint_tasks", "В спринт можно включить карточки выбранного проекта.");
            }
            const sprint = { ...fields, availability, revision: updateId ? previous.revision + 1 : 0 };
            if (updateId) sprints[index] = sprint;
            else sprints.push(sprint);
            outcome = { sprint, created: !updateId };
            return document;
        });
        return outcome;
    }
}

module.exports = { SprintService };
