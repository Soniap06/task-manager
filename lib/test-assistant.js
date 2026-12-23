const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { AppError } = require("./errors");
const { taskTypes } = require("./task-draft");
const {
    selectedFiles, demoDir, demoRepositoryDir, validateCases, explicitTestCases, suggestedTestCases, proposalDiff, runTestProposal
} = require("./test-proposal");
const {
    documentationPath, documentationPaths, filterDocumentationFiles, documentationSection,
    prepareDocumentation, prepareReference, referenceKey
} = require("./documentation-proposal");

const lifetimeMs = 30 * 60_000;
const [sourcePath] = selectedFiles;
const casesName = "average.cases.json";
const branchPrefixes = [...Object.values(taskTypes), "chore"];
const unknownCommit = () => new AppError(409, "test_commit_unknown", "GitHub мог записать изменения. Повторите подтверждение, чтобы проверить результат.");

function proposalKey(taskId, mode) {
    if (mode !== "tests" && mode !== "documentation") {
        throw new AppError(400, "assistant_mode", "Выберите тесты или обновление документации.");
    }
    return `${taskId}:${mode}`;
}

function splitFile(file) {
    const directory = path.posix.dirname(file);
    return [directory === "." ? "" : directory, path.posix.basename(file)];
}

class TestAssistant {
    constructor(tasks, projects, generate) {
        this.tasks = tasks;
        this.projects = projects;
        this.generate = generate;
        this.proposals = new Map();
        this.busy = new Map();
    }

    scope(taskId, projectId) {
        const task = this.tasks.findActive(taskId);
        if (!projectId || task.projectId !== projectId) throw new AppError(404, "test_task", "Карточка не найдена в этом проекте.");
        const project = this.projects.find(projectId);
        if (project.archived || task.state !== "branch_created" || !task.branch ||
            task.branch === task.baseBranch || task.branch === project.baseBranch ||
            !branchPrefixes.some((prefix) => task.branch.startsWith(`${prefix}/`))) {
            throw new AppError(409, "test_branch", "Для работы помощника нужна отдельная ветка карточки в активном проекте.");
        }
        return { task, project };
    }

    async lock(taskId, action) {
        if (this.busy.has(taskId)) throw new AppError(409, "test_busy", "Дождитесь завершения операции в карточке.");
        const request = Promise.resolve().then(action);
        this.busy.set(taskId, request);
        try { return await request; } finally { this.busy.delete(taskId); }
    }

    view({ id, head, branch, diff, file, source, check, applyUncertain, commit }) {
        return { id, head, branch, diff, file, source, check, applyUncertain, commit };
    }

    async current(taskId, projectId, mode = "tests") {
        const key = proposalKey(taskId, mode);
        this.scope(taskId, projectId);
        await this.busy.get(taskId)?.catch(() => {});
        const { task } = this.scope(taskId, projectId);
        const proposal = this.proposals.get(key);
        if (!proposal || proposal.projectId !== projectId || proposal.branch !== task.branch || proposal.expiresAt <= Date.now()) return null;
        return this.view(proposal);
    }

    async documentationFiles(taskId, projectId) {
        const { task } = this.scope(taskId, projectId);
        const github = await this.projects.context(projectId, task);
        const head = await github.getRef(task.branch, "read");
        if (!head) throw new AppError(409, "test_branch", "Ветка карточки отсутствует на GitHub.");
        return filterDocumentationFiles(await github.listFilePathsAtCommit(head));
    }

    async preview(taskId, { projectId, files, mode = "tests" }) {
        const key = proposalKey(taskId, mode);
        const { task } = this.scope(taskId, projectId);
        if (mode === "tests" && (!Array.isArray(files) || files.length !== selectedFiles.length ||
            !selectedFiles.every((file) => files.includes(file)))) {
            throw new AppError(400, "test_paths", "Выберите исходник и файл тестов учебной функции.");
        }
        const [source, file] = mode === "tests" ? selectedFiles : documentationPaths(files);
        return this.lock(taskId, async () => {
            const now = Date.now();
            for (const [savedKey, proposal] of this.proposals) {
                if (proposal.expiresAt <= now && !this.busy.has(proposal.taskId)) this.proposals.delete(savedKey);
            }
            if (this.proposals.size >= 100 && !this.proposals.has(key)) {
                throw new AppError(429, "test_limit", "Открыто слишком много предложений. Отклоните старое или повторите позже.");
            }
            if (this.proposals.get(key)?.applyUncertain) throw unknownCommit();
            const github = await this.projects.context(projectId, task);
            const head = await github.getRef(task.branch, "read");
            if (!head) throw new AppError(409, "test_branch", "Ветка карточки отсутствует на GitHub.");
            const { previous, content, check } = mode === "tests"
                ? await this.prepareTests(github, head, task)
                : await this.prepareDocumentation(github, head, task, source, file);
            const proposal = { id: randomUUID(), taskId, projectId, branch: task.branch, head, file, source, content,
                diff: proposalDiff(file, previous, content), check, expiresAt: Date.now() + lifetimeMs };
            this.proposals.set(key, proposal);
            return this.view(proposal);
        });
    }

    async prepareTests(github, head, task) {
        const [[source, previous, checker], [bundledSource, bundledChecker]] = await Promise.all([
            github.readFilesAtCommit(demoRepositoryDir, ["average.cjs", casesName, "check.cjs"], head).catch((error) => {
                if (error.code !== "test_files_missing") throw error;
                throw new AppError(409, "test_files_missing", `В ветке карточки отсутствуют файлы учебного примера в ${demoRepositoryDir}. Выберите ветку с этим примером.`);
            }),
            Promise.all(["average.cjs", "check.cjs"].map((file) => readFile(path.join(demoDir, file), "utf8")))
        ]);
        if (source !== bundledSource || checker !== bundledChecker) {
            throw new AppError(409, "test_source", "Исходник или команда тестов отличаются от учебной версии. Выберите ветку со штатным примером.");
        }
        let parsed;
        try { parsed = JSON.parse(previous); } catch {
            throw new AppError(409, "test_cases", "В ветке некорректный JSON учебных тестов.");
        }
        const existing = validateCases(parsed);
        const explicit = explicitTestCases(task.description || "") ?? explicitTestCases(task.title || "");
        const proposed = explicit ?? suggestedTestCases(await this.generate("", { testProposal: {
            task: { title: task.title, description: task.description },
            source: { path: sourcePath, code: source },
            existing
        } }));
        const known = new Map(existing.map(({ values, expected }) => [JSON.stringify(values), expected]));
        const newCases = proposed.filter(({ values, expected }) => {
            const key = JSON.stringify(values);
            if (explicit && known.has(key) && known.get(key) !== expected) {
                throw new AppError(409, "test_case_conflict", "Для указанного массива в ветке уже есть тест с другим ожидаемым результатом.");
            }
            if (known.has(key)) return false;
            known.set(key, expected);
            return true;
        });
        if (!newCases.length || existing.length + newCases.length > 24) {
            throw new AppError(409, "test_cases", "Нужны новые сценарии. В файле допускается не более 24 тестов.");
        }
        const content = JSON.stringify({ cases: [...existing, ...newCases] }, null, 4) + "\n";
        return { previous, content, check: await runTestProposal(content) };
    }

    async prepareDocumentation(github, head, task, sourceFile, targetFile) {
        const [sourceDirectory, sourceName] = splitFile(sourceFile);
        const [targetDirectory, targetName] = splitFile(targetFile);
        const options = { optional: [targetName] };
        const [code, previous] = sourceDirectory === targetDirectory
            ? await github.readFilesAtCommit(sourceDirectory, [sourceName, targetName], head, options)
            : (await Promise.all([
                github.readFilesAtCommit(sourceDirectory, [sourceName], head),
                github.readFilesAtCommit(targetDirectory, [targetName], head, options)
            ])).flat();
        const demo = sourceFile === sourcePath && targetFile === documentationPath &&
            code === await readFile(path.join(demoDir, "average.cjs"), "utf8");
        const sectionKey = demo ? "average" : referenceKey(sourceFile);
        const section = documentationSection(previous, sectionKey);
        const context = {
            task: { title: task.title, description: task.description },
            source: { path: sourceFile, code }
        };
        let prepared;
        if (demo) {
            prepared = await prepareDocumentation(await this.generate("", { documentationProposal: context }), section);
        } else {
            const generateReference = async (referenceProposal) => prepareReference(
                await this.generate("", { referenceProposal }), context.source, sectionKey, section
            );
            try {
                prepared = await generateReference({ source: context.source });
            } catch (error) {
                if (!["documentation_placeholder", "documentation_example_import"].includes(error.code)) throw error;
                prepared = await generateReference({ source: context.source, retry: error.code });
            }
        }
        if (prepared.content === previous) {
            throw new AppError(409, "documentation_unchanged", "Файл уже содержит это описание. Уточните задачу и повторите.");
        }
        return { previous, ...prepared };
    }

    async decide(taskId, { projectId, id, action, mode = "tests" }) {
        const key = proposalKey(taskId, mode);
        return this.lock(taskId, async () => {
            const { task } = this.scope(taskId, projectId);
            const proposal = this.proposals.get(key);
            if (!proposal || proposal.id !== id || proposal.projectId !== projectId || proposal.expiresAt <= Date.now()) {
                throw new AppError(409, "test_proposal_missing", "Предложение устарело. Подготовьте его повторно.");
            }
            if (action === "discard") {
                if (proposal.commit) throw new AppError(409, "test_already_applied", "Изменения уже записаны в ветку.");
                if (proposal.applyUncertain) throw unknownCommit();
                this.proposals.delete(key);
                return { discarded: true };
            }
            if (action !== "apply") throw new AppError(400, "test_action", "Выберите применить или отклонить.");
            if (proposal.commit) return { commit: proposal.commit };
            if (proposal.check.status !== "passed" || task.branch !== proposal.branch) {
                throw new AppError(409, "test_not_verified", "Изменения можно применить после успешной проверки в этой ветке.");
            }
            return this.tasks.serial(async () => {
                const current = this.scope(taskId, projectId).task;
                if (current.branch !== proposal.branch) throw new AppError(409, "test_branch_changed", "Ветка карточки изменилась.");
                const github = await this.projects.context(projectId, current);
                const message = `${mode === "tests" ? "Add suggested tests" : "Update documentation"} (Task Manager ${id})`;
                const head = await github.getRef(proposal.branch, "read");
                const [directory, name] = splitFile(proposal.file);
                let oid;
                if (head === proposal.head) {
                    try {
                        oid = await github.commitFileOnBranch({
                            branch: proposal.branch, parent: proposal.head, path: proposal.file, content: proposal.content, message
                        });
                    } catch (error) {
                        if (!proposal.applyUncertain && (error.code === "github_test_commit" || [401, 403, 422].includes(error.upstreamStatus))) throw error;
                        proposal.applyUncertain = true;
                        throw unknownCommit();
                    }
                } else if (head && await github.isTestProposalCommit(head, proposal.head, message) &&
                    (await github.readFilesAtCommit(directory, [name], head))[0] === proposal.content) {
                    oid = head;
                } else {
                    if (proposal.applyUncertain) throw new AppError(409, "test_commit_unknown", "Ветка изменилась после попытки записи. Проверьте её историю на GitHub.");
                    this.proposals.delete(key);
                    throw new AppError(409, "test_branch_changed", "В ветке появился новый коммит. Подготовьте предложение повторно.");
                }
                proposal.applyUncertain = false;
                proposal.commit = { oid, url: `https://github.com/${this.projects.find(projectId).fullName}/commit/${oid}` };
                return { commit: proposal.commit };
            });
        });
    }
}

module.exports = { TestAssistant };
