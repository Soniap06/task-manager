const { randomUUID } = require("node:crypto");
const { AppError, publicError } = require("./errors");
const { selectDiff } = require("./code-review");
const { reviewControlChecks, applyReviewControlChecks } = require("./review-control-checks");

const reviewActions = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);
const severityLabels = { bug: "Ошибка", security: "Безопасность", performance: "Производительность", maintainability: "Поддерживаемость" };

class CodeReviewService {
    constructor({ tasks, projects, generate, database, workspace, store }) {
        this.tasks = tasks;
        this.projects = projects;
        this.generate = generate;
        this.database = database;
        this.workspace = workspace;
        this.store = store;
        this.active = new Set();
        this.reviewQueue = Promise.resolve();
    }

    runInBackground(event) {
        const job = this.handleWebhook(event).catch(() => {});
        this.active.add(job);
        job.finally(() => this.active.delete(job));
    }

    async close() { await Promise.allSettled([...this.active]); }

    findTask(projectId, number) {
        return this.store.list({ includeArchived: true }).find((task) => task.projectId === projectId && task.pullRequest?.number === number) || null;
    }

    async saveTaskReview(projectId, number, review) {
        await this.tasks.serial(async () => {
            const task = this.findTask(projectId, number);
            if (task) {
                await this.tasks.save(task, { review });
            }
        });
    }

    storeRun(projectId, number, headSha, state, { reviewUrl = null, summary = "", error = null } = {}) {
        const existing = this.database.prepare("SELECT id FROM code_reviews WHERE project_id=? AND pull_request_number=? AND head_sha=?")
            .get(projectId, number, headSha);
        if (existing) {
            this.database.prepare("UPDATE code_reviews SET state=?, review_url=?, summary=?, error=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
                .run(state, reviewUrl, summary, error, existing.id);
            return existing.id;
        }
        const id = randomUUID();
        this.database.prepare("INSERT INTO code_reviews (id, project_id, pull_request_number, head_sha, state, review_url, summary, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, projectId, number, headSha, state, reviewUrl, summary, error);
        return id;
    }

    claim(projectId, number, headSha, retry = false) {
        this.database.exec("BEGIN IMMEDIATE");
        try {
            const existing = this.database.prepare("SELECT id, state, review_url, updated_at FROM code_reviews WHERE project_id=? AND pull_request_number=? AND head_sha=?")
                .get(projectId, number, headSha);
            const expired = existing?.state === "running" && Date.parse(existing.updated_at) < Date.now() - 15 * 60_000;
            const published = existing?.state === "completed" || (existing?.state === "limited" && existing.review_url);
            const shouldSkip = existing && (published || (existing.state === "running" ? !expired : !retry));
            if (shouldSkip) {
                this.database.exec("COMMIT");
                return false;
            }
            if (existing) this.database.prepare("UPDATE code_reviews SET state='running', review_url=NULL, summary='', error=NULL, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(existing.id);
            else this.database.prepare("INSERT INTO code_reviews (id, project_id, pull_request_number, head_sha, state) VALUES (?, ?, ?, ?, 'running')")
                .run(randomUUID(), projectId, number, headSha);
            this.database.exec("COMMIT");
            return true;
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    async handleWebhook(event) {
        if (!event || event.type !== "pull_request" || !Number.isSafeInteger(event.number) || event.number < 1) return;
        if (!reviewActions.has(event.action)) return;
        return this.review(event.projectId, event.number, false);
    }

    async retryTask(taskId) {
        const task = this.tasks.findActive(taskId);
        if (task.column !== "review" || !task.pullRequest?.number || !task.projectId) {
            throw new AppError(409, "review_task", "Карточка должна быть в колонке «На проверке» и иметь созданный Pull Request.");
        }
        return this.review(task.projectId, task.pullRequest.number, true);
    }

    review(projectId, number, retry) {
        const job = this.reviewQueue.then(() => this.runReview(projectId, number, retry));
        this.reviewQueue = job.catch(() => {});
        return job;
    }

    async runReview(projectId, number, retry) {
        let github;
        let current;
        try {
            github = await this.projects.context(projectId);
            current = await github.getPullRequest(number);
        } catch (error) {
            const task = this.findTask(projectId, number);
            if (task) await this.saveTaskReview(projectId, number, { state: "error", headSha: null, summary: "Не удалось получить состояние PR из GitHub.", error: publicError(error) });
            throw error;
        }
        if (current.state !== "open" || current.draft) {
            const summary = current.state !== "open" ? "PR закрыт; проверка не запускается." : "PR находится в черновике; проверка начнётся после перевода в готовое состояние.";
            await this.saveTaskReview(projectId, number, { state: "skipped", headSha: current.headSha, summary, error: null });
            return { state: "skipped", summary };
        }
        if (!this.claim(projectId, number, current.headSha, retry)) {
            const existing = this.database.prepare("SELECT state, review_url, summary, error FROM code_reviews WHERE project_id=? AND pull_request_number=? AND head_sha=?")
                .get(projectId, number, current.headSha);
            if (existing) await this.saveTaskReview(projectId, number, { state: existing.state, headSha: current.headSha, summary: existing.summary, reviewUrl: existing.review_url, error: existing.error ? JSON.parse(existing.error) : null });
            return existing || { state: "running", summary: "Проверка уже запущена." };
        }
        await this.saveTaskReview(projectId, number, { state: "running", headSha: current.headSha, summary: "Проверяем текущие изменения PR…", error: null });
        const run = this.database.prepare("SELECT id FROM code_reviews WHERE project_id=? AND pull_request_number=? AND head_sha=?")
            .get(projectId, number, current.headSha);
        const marker = `<!-- task-manager-review:${run.id} -->`;
        try {
            const published = await github.findPullRequestReview(number, current.headSha, marker);
            if (published) {
                const state = published.body.includes("<!-- task-manager-review-limited -->") ? "limited" : "completed";
                const summary = published.body.slice(0, published.body.indexOf(marker)).trim();
                this.storeRun(projectId, number, current.headSha, state, { reviewUrl: published.url, summary });
                await this.saveTaskReview(projectId, number, { state, headSha: current.headSha, summary, reviewUrl: published.url, error: null });
                return { state, reviewUrl: published.url, summary };
            }
            const selection = selectDiff(await github.listPullRequestFiles(number));
            if (selection.limited) {
                this.storeRun(projectId, number, current.headSha, "limited", { summary: selection.reason });
                await this.saveTaskReview(projectId, number, { state: "limited", headSha: current.headSha, summary: selection.reason, error: null });
                this.workspace.recordEvent(projectId, "code_review", `PR #${number}: проверка ограничена — ${selection.reason}`);
                return { state: "limited", summary: selection.reason };
            }

            const controlChecks = await reviewControlChecks(github, selection.files, current.headSha);
            const result = await this.generate("", { codeReview: {
                task: { title: current.title, description: this.findTask(projectId, number)?.description || current.description || "" },
                files: selection.files,
                linesByFile: selection.linesByFile,
                ...(controlChecks.length ? { controlChecks } : {})
            } });
            const latest = await github.getPullRequest(number);
            if (latest.state !== "open" || latest.draft) {
                const summary = latest.state !== "open" ? "PR закрыт во время проверки; результат не опубликован." : "PR переведён в черновик во время проверки; результат не опубликован.";
                this.storeRun(projectId, number, current.headSha, "stale", { summary });
                await this.saveTaskReview(projectId, number, { state: "stale", headSha: current.headSha, summary, error: null });
                return { state: "stale", summary };
            }
            if (latest.headSha !== current.headSha) {
                const summary = "В PR появился новый коммит во время проверки. Старый результат не опубликован; ожидается проверка новой версии.";
                this.storeRun(projectId, number, current.headSha, "stale", { summary });
                await this.saveTaskReview(projectId, number, { state: "stale", headSha: current.headSha, summary, error: null });
                this.workspace.recordEvent(projectId, "code_review", `PR #${number}: результат по устаревшему коммиту не опубликован.`);
                return { state: "stale", summary };
            }

            const comments = applyReviewControlChecks(result.comments, controlChecks).map((item) => ({
                path: item.path, line: item.line, side: "RIGHT",
                body: `**${severityLabels[item.severity]} — ${item.problem}**\n\n${item.explanation}`
            }));
            const summary = comments.length
                ? `Автоматическая проверка нашла замечаний: ${comments.length}.`
                : "Автоматическая проверка не нашла замечаний в рассмотренных изменениях.";
            const state = selection.reason ? "limited" : "completed";
            const review = await github.submitPullRequestReview(number, {
                commitId: current.headSha,
                body: [summary, selection.reason, marker, state === "limited" ? "<!-- task-manager-review-limited -->" : ""].filter(Boolean).join("\n\n"),
                comments
            });
            const fullSummary = [summary, selection.reason].filter(Boolean).join(" ");
            this.storeRun(projectId, number, current.headSha, state, { reviewUrl: review.url, summary: fullSummary });
            await this.saveTaskReview(projectId, number, { state, headSha: current.headSha, summary: fullSummary, reviewUrl: review.url, error: null });
            this.workspace.recordEvent(projectId, "code_review", `PR #${number}: ${fullSummary}`);
            return { state, reviewUrl: review.url, summary: fullSummary };
        } catch (error) {
            if (error.code === "body_too_large") {
                const summary = "Ответ GitHub со списком изменений слишком большой; автоматическая проверка пропущена.";
                this.storeRun(projectId, number, current.headSha, "limited", { summary });
                await this.saveTaskReview(projectId, number, { state: "limited", headSha: current.headSha, summary, error: null });
                this.workspace.recordEvent(projectId, "code_review", `PR #${number}: ${summary}`);
                return { state: "limited", summary };
            }
            const safe = publicError(error);
            const summary = safe.message || "Автоматическая проверка не завершена.";
            this.storeRun(projectId, number, current.headSha, "error", { summary, error: JSON.stringify(safe) });
            await this.saveTaskReview(projectId, number, { state: "error", headSha: current.headSha, summary, error: safe });
            this.workspace.recordEvent(projectId, "code_review", `PR #${number}: автоматическая проверка завершилась ошибкой.`);
            return { state: "error", summary };
        }
    }
}

module.exports = { CodeReviewService, reviewActions };
