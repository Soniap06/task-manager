function setupTestAssistant({ byId, api }) {
    const dialog = byId("testAssistantDialog");
    const title = byId("testAssistantTitle");
    const form = byId("testAssistantForm");
    const status = byId("testAssistantStatus");
    const preview = byId("testAssistantPreview");
    const diff = byId("testAssistantDiff");
    const check = byId("testAssistantCheck");
    const output = byId("testAssistantOutput");
    const source = byId("testAssistantSource");
    const cases = byId("testAssistantCases");
    const testFields = byId("testAssistantTestFiles");
    const documentationFields = byId("testAssistantDocumentationFiles");
    const documentationSource = byId("documentationSource");
    const documentationTarget = byId("documentationTarget");
    const sourceList = byId("documentationSourceList");
    const targetList = byId("documentationTargetList");
    const destination = byId("testAssistantDestination");
    const branch = byId("testAssistantBranch");
    const generate = byId("generateTests");
    const apply = byId("applyTests");
    const discard = byId("discardTests");
    const commit = byId("testAssistantCommit");
    const checkLabels = { passed: "Проверка пройдена", failed: "Проверка завершилась с ошибкой", timeout: "Истекло время проверки" };
    let active;

    function render(state) {
        const documentation = state.mode === "documentation";
        const locked = state.busy || Boolean(state.proposal);
        const selected = documentation ? documentationSource.value.trim() && documentationTarget.value.trim() : source.checked && cases.checked;
        generate.disabled = locked || !selected;
        source.disabled = cases.disabled = documentation || locked;
        documentationSource.disabled = documentationTarget.disabled = !documentation || locked;
        form.hidden = Boolean(state.proposal);
        preview.hidden = !state.proposal;
        apply.disabled = state.busy || state.proposal?.check.status !== "passed";
        discard.disabled = state.busy || !state.proposal || state.proposal.applyUncertain;
        apply.textContent = state.proposal?.applyUncertain ? "Повторить подтверждение" : "Записать в ветку";
    }

    function options(list, paths) {
        list.replaceChildren(...paths.map((path) => {
            const option = document.createElement("option");
            option.value = path;
            return option;
        }));
    }

    function post(state, operation, body) {
        return api(`/api/tasks/${encodeURIComponent(state.task.id)}/test-assistant/${operation}`, {
            method: "POST", body: JSON.stringify({ projectId: state.task.projectId, mode: state.mode, ...body })
        });
    }

    function showCommit(result) {
        status.textContent = "Изменения записаны в ветку карточки.";
        if (result?.url?.startsWith("https://github.com/")) {
            commit.href = result.url;
            commit.hidden = false;
        }
    }

    function renderDiff(patch) {
        const lines = patch.replace(/\n$/u, "").split("\n");
        diff.replaceChildren(...lines.flatMap((line, index) => {
            if ((index === 0 && line.startsWith("--- ")) || (index === 1 && line.startsWith("+++ ")) ||
                line.startsWith("@@ ") || /^[+ -]<!-- task-manager:(?:average|[a-f0-9]{64}):(start|end) -->\r?$/u.test(line)) return [];
            const row = document.createElement("span");
            const sign = document.createElement("span");
            const code = document.createElement("code");
            const marker = line[0];
            row.className = marker === "+" ? "assistant-diff-line assistant-added" : marker === "-"
                ? "assistant-diff-line assistant-removed" : "assistant-diff-line";
            sign.textContent = marker === "+" || marker === "-" ? marker : "";
            code.textContent = /^[+ -]/u.test(line) ? line.slice(1) : line;
            row.appendChild(sign);
            row.appendChild(code);
            return [row];
        }));
    }

    function showProposal(state, result) {
        if (result?.commit) {
            showCommit(result.commit);
            return;
        }
        state.proposal = result;
        if (!result) {
            status.textContent = "";
            return;
        }
        status.textContent = result.applyUncertain
            ? "GitHub мог записать изменения. Повторите подтверждение, чтобы проверить результат."
            : "";
        renderDiff(result.diff);
        destination.textContent = result.file || "";
        branch.textContent = `Ветка ${result.branch} · коммит ${result.head.slice(0, 12)}`;
        const format = result.check.scope === "format";
        check.textContent = format ? "Формат Markdown проверен" : checkLabels[result.check.status];
        check.dataset.state = result.check.status;
        const failures = result.check.failures?.map(({ name, values, expected, actual }) =>
            `${name}\nВызов average(${JSON.stringify(values)}). Ожидалось ${expected}, получено ${actual}.`
        ).join("\n\n");
        output.textContent = format ? "Проверены формат Markdown и границы раздела. Примеры не запускались."
            : failures || result.check.output || "Команда не вернула текста.";
    }

    async function open(task, mode = "tests") {
        const documentation = mode === "documentation";
        const state = { task, mode, busy: true, proposal: null };
        active = state;
        title.textContent = documentation ? "Обновить документацию" : "Выберите файлы";
        testFields.hidden = documentation;
        documentationFields.hidden = !documentation;
        documentationSource.value = documentationTarget.value = "";
        sourceList.replaceChildren();
        targetList.replaceChildren();
        generate.textContent = documentation ? "Подготовить изменения" : "Сгенерировать тесты";
        status.textContent = documentation ? "Загружаем файлы ветки…" : "Загружаем предложение…";
        commit.hidden = true;
        source.checked = cases.checked = true;
        render(state);
        dialog.showModal();
        try {
            const query = new URLSearchParams({ projectId: task.projectId, mode });
            const url = `/api/tasks/${encodeURIComponent(task.id)}/test-assistant`;
            const [restored, catalog] = await Promise.allSettled([
                api(`${url}/proposal?${query}`),
                documentation ? api(`${url}/files?${query}`) : null
            ]);
            if (state !== active) return;
            if (documentation && catalog.status === "fulfilled") {
                options(sourceList, catalog.value.sources);
                options(targetList, catalog.value.documents);
            }
            if (restored.status === "rejected") throw restored.reason;
            const { proposal } = restored.value;
            if (documentation && proposal) {
                documentationSource.value = proposal.source || "";
                documentationTarget.value = proposal.file || "";
            }
            showProposal(state, proposal);
            if (documentation && !proposal && (catalog.status === "rejected" || !catalog.value.complete)) {
                status.textContent = "Если файла нет в списке, введите путь вручную.";
            }
        } catch (error) {
            if (state === active) status.textContent = error.message;
        } finally {
            state.busy = false;
            if (state === active) render(state);
        }
    }

    byId("closeTestAssistant").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => { active = null; });
    source.addEventListener("change", () => { if (active) render(active); });
    cases.addEventListener("change", () => { if (active) render(active); });
    documentationSource.addEventListener("input", () => { if (active) render(active); });
    documentationTarget.addEventListener("input", () => { if (active) render(active); });
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const state = active;
        if (!state || generate.disabled) return;
        state.busy = true;
        commit.hidden = true;
        const documentation = state.mode === "documentation";
        status.textContent = documentation ? "Готовим изменения документации…" : "Готовим сценарии и запускаем проверку…";
        render(state);
        try {
            const files = documentation ? [documentationSource.value.trim(), documentationTarget.value.trim()] : [source.value, cases.value];
            const result = await post(state, "preview", { files });
            if (state !== active) return;
            showProposal(state, result);
        } catch (error) {
            if (state === active) status.textContent = error.message;
        } finally {
            state.busy = false;
            if (state === active) {
                render(state);
                if (state.proposal) check.focus();
            }
        }
    });

    async function decide(action) {
        const state = active;
        const button = action === "apply" ? apply : discard;
        if (!state || button.disabled) return;
        state.busy = true;
        status.textContent = action === "apply" ? "Записываем изменения в ветку…" : "Отклоняем предложение…";
        render(state);
        try {
            const result = await post(state, "decide", { id: state.proposal.id, action });
            if (state !== active) return;
            state.proposal = null;
            if (result.commit) showCommit(result.commit);
            else status.textContent = "Предложение отклонено.";
        } catch (error) {
            if (state === active) {
                status.textContent = error.message;
                if (["test_branch_changed", "test_proposal_missing"].includes(error.code)) state.proposal = null;
                if (error.code === "test_commit_unknown") state.proposal.applyUncertain = true;
            }
        } finally {
            state.busy = false;
            if (state === active) render(state);
        }
    }
    apply.addEventListener("click", () => decide("apply"));
    discard.addEventListener("click", () => decide("discard"));
    return open;
}
