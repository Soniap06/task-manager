function setupSprintPlan({ byId, api, element, currentProject, onSaved }) {
    const dialog = byId("sprintPlanDialog");
    const sprintPicker = byId("sprintPlanSprint");
    const pickerField = byId("sprintPlanPicker");
    const contextLabel = byId("sprintPlanContext");
    const list = byId("sprintPlanRows");
    const summary = byId("sprintPlanLoad");
    const status = byId("sprintPlanStatus");
    const confirm = byId("confirmSprintPlan");
    const retry = byId("retrySprintPlan");
    const groupNames = new Map(EmployeeOptions.groups.map(({ id, name }) => [id, name]));
    const hours = (amount) => `${amount.toLocaleString("ru-RU")} ч`;
    const reviewed = new Map();
    let view;

    const isCurrent = (state) => view === state && dialog.open && currentProject()?.id === state.projectId;

    function option(value, label) {
        const item = element("option", "", label);
        item.value = value;
        return item;
    }

    function render(state, plan, focusId) {
        list.replaceChildren();
        for (const row of plan.rows) {
            const item = element("article", "sprint-plan-row");
            const detailsColumn = element("div");
            detailsColumn.appendChild(element("h3", "", row.title));
            const groups = row.requiredGroups.map((id) => groupNames.get(id) || id).join(", ");
            detailsColumn.appendChild(element("p", "sprint-hours-hint",
                [row.estimatedHours === null ? "Без оценки" : hours(row.estimatedHours), groups || "Компетенции не указаны"].join(" · ")));
            if (row.description) {
                const details = element("details");
                details.appendChild(element("summary", "", "Описание"));
                details.appendChild(element("p", "", row.description));
                detailsColumn.appendChild(details);
            }
            item.appendChild(detailsColumn);
            const field = element("label", "draft-field", "Исполнитель");
            const select = element("select");
            const hasChoice = Object.hasOwn(state.choices, row.id);
            const choice = hasChoice ? state.choices[row.id] ?? "" : "auto";
            const suggested = !hasChoice && row.assigneeId
                ? state.people.get(row.assigneeId) || row.candidates.find(({ employeeId }) => employeeId === row.assigneeId)?.name
                : null;
            select.appendChild(option("auto", suggested ? `Предложено: ${suggested}` : "Подобрать автоматически"));
            select.appendChild(option("", "Оставить без исполнителя"));
            for (const candidate of row.candidates) select.appendChild(option(candidate.employeeId, candidate.name));
            if (row.conflict) select.appendChild(option(choice, `Недоступен: ${state.people.get(choice) || "исполнитель"}`));
            select.value = choice;
            select.addEventListener("change", () => {
                if (select.value === "auto") delete state.choices[row.id];
                else state.choices[row.id] = select.value || null;
                reviewed.delete(state.key);
                return calculate(state, { focusId: row.id });
            });
            field.appendChild(select);
            item.appendChild(field);
            if (row.issue) item.appendChild(element("p", "sprint-plan-warning", row.issue));
            list.appendChild(item);
            if (focusId === row.id) select.focus();
        }
        const participants = plan.loads.filter((load) => load.capacity !== null);
        summary.replaceChildren(...participants.map((load) => {
            const name = state.people.get(load.employeeId) || load.employeeId;
            const balance = load.overloadHours ? `перегрузка на ${hours(load.overloadHours)}` : `остаток ${hours(load.availableHours)}`;
            const missing = load.unknownTasks ? " · есть задачи без оценки" : "";
            return element("li", load.overloadHours ? "sprint-plan-warning" : "", `${name} · загрузка ${hours(load.assignedHours)} · ${balance}${missing}`);
        }));
        confirm.disabled = !plan.rows.length || plan.rows.some((row) => row.conflict);
    }

    function renderPendingSave(message) {
        status.textContent = message;
        sprintPicker.disabled = true;
        list.disabled = true;
        retry.hidden = true;
        confirm.textContent = "Повторить сохранение";
        confirm.disabled = false;
    }

    async function save(state) {
        if (!isCurrent(state) || state.busy) return;
        if (!state.saveRequest) {
            const sprint = state.sprints.find(({ id }) => id === sprintPicker.value);
            if (!sprint || !state.plan?.version || confirm.disabled) return;
            state.saveRequest = {
                projectId: state.projectId, sprintId: sprint.id, sprintRevision: sprint.revision,
                requestId: crypto.randomUUID(), drafts: state.drafts, choices: { ...state.choices }, version: state.plan.version
            };
            state.rememberSave(state.saveRequest);
        }
        state.busy = true;
        sprintPicker.disabled = true;
        list.disabled = true;
        confirm.disabled = true;
        retry.hidden = true;
        status.textContent = "Сохраняем подзадачи…";
        let response;
        try {
            response = await api("/api/sprints/plan", { method: "POST", body: JSON.stringify(state.saveRequest) });
        } catch (error) {
            state.busy = false;
            const rejected = [
                "sprint_plan_changed", "sprint_changed", "sprint_not_found", "sprint_plan_conflict",
                "project_archived", "project_not_found", "sprint_plan_tasks", "sprint_plan_choices", "sprint_plan_request"
            ].includes(error.code);
            if (rejected) {
                state.saveRequest = null;
                state.rememberSave(null);
            }
            if (!isCurrent(state)) return;
            if (!rejected) {
                renderPendingSave(`${error.message} Тот же план можно отправить повторно без дубликатов.`);
            } else if (["sprint_plan_changed", "sprint_plan_conflict"].includes(error.code) && state.sprints) {
                confirm.textContent = "Сохранить в Backlog";
                await calculate(state, { verify: true });
            } else {
                status.textContent = error.message;
            }
            return;
        }
        state.busy = false;
        state.finishSave();
        if (isCurrent(state)) {
            state.parent = null;
            dialog.close();
        }
        onSaved(state.projectId, response.taskIds.length);
    }

    async function calculate(state, { verify = false, focusId } = {}) {
        if (!isCurrent(state) || state.busy) return;
        const sprint = state.sprints.find(({ id }) => id === sprintPicker.value);
        if (!sprint) return;
        state.busy = true;
        sprintPicker.disabled = true;
        list.disabled = true;
        confirm.disabled = true;
        retry.hidden = true;
        status.textContent = verify ? "Проверяем актуальность плана…" : "Пересчитываем план…";
        try {
            const plan = await api("/api/sprints/plan-preview", {
                method: "POST",
                body: JSON.stringify({
                    projectId: state.projectId, sprintId: sprint.id, sprintRevision: sprint.revision,
                    choices: state.choices, ...(state.drafts ? { drafts: state.drafts } : {})
                })
            });
            if (!isCurrent(state)) return;
            const unchanged = JSON.stringify(state.plan) === JSON.stringify(plan);
            state.plan = plan;
            const snapshot = JSON.stringify({ sprintId: sprint.id, choices: state.choices, plan });
            list.disabled = false;
            render(state, plan, focusId);
            const unassigned = plan.rows.filter(({ assigneeId }) => !assigneeId).length;
            if (plan.rows.length === 0) status.textContent = "В спринте нет незавершённых подтверждённых карточек без исполнителя.";
            else if (!state.drafts && ((verify && unchanged && !confirm.disabled) || reviewed.get(state.key)?.snapshot === snapshot)) {
                reviewed.set(state.key, { snapshot, sprintId: sprint.id, choices: { ...state.choices } });
                status.textContent = "План проверен и подтверждён в этой вкладке.";
                confirm.disabled = true;
            } else if (verify) status.textContent = "Данные изменились. Проверьте обновлённый план.";
            else status.textContent = unassigned ? `Без исполнителя: ${unassigned} из ${plan.rows.length}.` : "";
        } catch (error) {
            if (isCurrent(state)) {
                status.textContent = error.message;
                retry.hidden = ["sprint_changed", "sprint_plan_changed", "sprint_not_found", "sprint_plan_tasks"].includes(error.code);
            }
        } finally {
            state.busy = false;
            if (isCurrent(state)) {
                sprintPicker.disabled = false;
                list.disabled = false;
            }
        }
    }

    function restoreParent() {
        const state = view;
        if (state?.parent && !state.parent.open && currentProject()?.id === state.projectId) {
            state.parent.showModal();
            state.opener?.focus();
        }
    }

    dialog.addEventListener("cancel", (event) => {
        if (view?.saveRequest && view.busy) event.preventDefault();
    });
    dialog.addEventListener("close", restoreParent);
    byId("closeSprintPlan").addEventListener("click", () => {
        if (view?.saveRequest && view.busy) return;
        dialog.close();
        restoreParent();
    });
    confirm.addEventListener("click", () => view.drafts ? save(view) : calculate(view, { verify: true }));
    retry.addEventListener("click", () => calculate(view));
    sprintPicker.addEventListener("change", () => {
        view.choices = {};
        view.plan = null;
        list.replaceChildren();
        summary.replaceChildren();
        return calculate(view);
    });
    return async ({ projectId, sprintId, drafts, parent, opener, saveRequest, rememberSave, finishSave }) => {
        if (dialog.open || currentProject()?.id !== projectId) return;
        const key = JSON.stringify([projectId, sprintId || null, drafts || null]);
        const saved = reviewed.get(key);
        const state = { projectId, drafts, key, parent, opener, saveRequest, rememberSave, finishSave, choices: { ...saved?.choices }, busy: false };
        view = state;
        pickerField.hidden = true;
        contextLabel.textContent = "";
        list.replaceChildren();
        summary.replaceChildren();
        confirm.disabled = true;
        confirm.textContent = drafts ? "Сохранить в Backlog" : "Подтвердить план";
        retry.hidden = true;
        status.textContent = "Загружаем спринты…";
        if (parent?.open) parent.close();
        dialog.showModal();
        if (saveRequest) {
            renderPendingSave("Осталось уточнить результат предыдущего сохранения.");
            return;
        }
        try {
            const [{ sprints }, employees] = await Promise.all([
                api(`/api/sprints?projectId=${encodeURIComponent(projectId)}`), api("/api/employees")
            ]);
            if (!isCurrent(state)) return;
            state.sprints = sprintId ? sprints.filter(({ id }) => id === sprintId) : sprints;
            state.people = new Map(employees.map(({ id, name }) => [id, name]));
            if (!state.sprints.length) {
                status.textContent = "Сначала сохраните спринт проекта с доступными часами.";
                return;
            }
            sprintPicker.replaceChildren(...state.sprints.map((sprint) => option(sprint.id, `${sprint.name} · ${sprint.startDate} — ${sprint.endDate}`)));
            sprintPicker.value = state.sprints.find(({ id }) => id === saved?.sprintId)?.id || state.sprints[0].id;
            if (sprintPicker.value !== saved?.sprintId) state.choices = {};
            pickerField.hidden = Boolean(sprintId);
            if (sprintId) contextLabel.textContent = state.sprints[0].name;
            await calculate(state);
        } catch (error) {
            if (isCurrent(state)) status.textContent = error.message;
        }
    };
}
