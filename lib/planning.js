const { AppError } = require("./errors");
const options = require("../public/js/employee-options");
const technologies = new Set(options.technologies.flatMap(([, items]) => items));
const groupIds = new Set(options.groups.map((group) => group.id));

function planningInput(input) {
    const result = {};
    if (Object.hasOwn(input, "estimatedHours")) {
        const hours = input.estimatedHours;
        if (hours !== null && (!Number.isFinite(hours) || hours < 0.5 || hours > 10000 || !Number.isInteger(hours * 2))) {
            throw new AppError(400, "task_hours", "Укажите оценку от 0,5 до 10000 часов с шагом 0,5 или оставьте её пустой.");
        }
        result.estimatedHours = hours;
    }
    for (const [field, allowed, maximum] of [["requiredGroups", groupIds, groupIds.size], ["requiredTechnologies", technologies, 50]]) {
        if (!Object.hasOwn(input, field)) continue;
        const values = input[field];
        if (!Array.isArray(values) || values.length > maximum || values.some((value) => typeof value !== "string" || !allowed.has(value))) {
            throw new AppError(400, "task_competencies", "Выберите компетенции и технологии из справочника.");
        }
        result[field] = [...new Set(values)];
    }
    return result;
}

function knownHours(task) {
    return Number.isFinite(task.estimatedHours) && task.estimatedHours > 0 ? task.estimatedHours : null;
}

function workloads(employees, tasks, excludeId = null, availability) {
    const inSprint = availability !== undefined;
    return employees.map((employee) => {
        const capacity = inSprint ? (availability[employee.id] ?? null) : employee.capacity;
        const assigned = tasks.filter((task) => !task.archivedAt && task.id !== excludeId && task.assigneeId === employee.id &&
            (inSprint || task.branch || task.confirmedAt) && (task.column || task.status) !== "done");
        const assignedHours = assigned.reduce((total, task) => total + (knownHours(task) || 0), 0);
        const unknownTasks = assigned.filter((task) => knownHours(task) === null).length;
        return {
            employeeId: employee.id, assignedTasks: assigned.length, assignedHours, unknownTasks, capacity,
            availableHours: capacity === null ? null : Math.max(0, capacity - assignedHours),
            overloadHours: capacity === null ? null : Math.max(0, assignedHours - capacity)
        };
    });
}

function assignmentPreview(task, input, employees, tasks, { availability } = {}) {
    const fields = { ...task, ...planningInput(input) };
    const requiredGroups = fields.requiredGroups || [];
    const requiredTechnologies = fields.requiredTechnologies || [];
    const hours = knownHours(fields);
    const ready = hours !== null && requiredGroups.length > 0 && (task.column || task.status) !== "done";
    const load = workloads(employees, tasks, task.id, availability);
    const candidates = employees.map((employee, index) => {
        const workload = load[index];
        const missingGroups = requiredGroups.filter((id) => !(employee.groups || []).includes(id));
        const matchingTechnologies = requiredTechnologies.filter((name) => (employee.stack || []).includes(name));
        const projectedHours = workload.assignedHours + (hours || 0);
        const reasons = [];
        if (!ready) reasons.push("Укажите оценку и группы для незавершённой задачи.");
        if (employee.executor_type !== "human") reasons.push("Выполнение задач ИИ-агентом ещё не подключено.");
        if (missingGroups.length) reasons.push("Не все требуемые компетенции указаны в профиле.");
        if (workload.unknownTasks) reasons.push("У назначенных задач есть неизвестные оценки.");
        if (workload.capacity === null) reasons.push("Часы на спринт не заданы.");
        else if (hours !== null && projectedHours > workload.capacity) reasons.push("Недостаточно свободных часов.");
        return { ...workload, name: employee.name, missingGroups, matchingTechnologies, projectedHours, eligible: reasons.length === 0, reasons };
    });
    const technologyPriority = availability === undefined
        ? (a, b) => b.matchingTechnologies.length - a.matchingTechnologies.length
        : () => 0;
    candidates.sort((a, b) => Number(b.eligible) - Number(a.eligible) || technologyPriority(a, b) ||
        (b.availableHours ?? -1) - (a.availableHours ?? -1) || a.employeeId.localeCompare(b.employeeId));
    return { ready, estimatedHours: hours, requiredGroups, requiredTechnologies, candidates, recommendedId: candidates.find((candidate) => candidate.eligible)?.employeeId || null };
}

function validateRecommended(task, employees, tasks, scope) {
    const preview = assignmentPreview(task, {}, employees, tasks, scope);
    const candidate = preview.candidates.find((item) => item.employeeId === task.assigneeId);
    if (!candidate?.eligible) throw new AppError(409, "assignment_changed", "Рекомендация устарела или исполнитель не подходит. Обновите подбор; введённые данные сохранены в форме.");
}

module.exports = { planningInput, workloads, assignmentPreview, validateRecommended };
