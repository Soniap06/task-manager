const { AppError, publicError } = require("./errors");

class PullRequestService {
    constructor(tasks, projects) {
        this.tasks = tasks;
        this.projects = projects;
    }

    moveToReview(id) {
        return this.tasks.serial(async () => {
            let task = this.tasks.find(id);
            if (task.column !== "review") task = await this.tasks.save(task, { column: "review" });
            return this.ensurePullRequest(task);
        });
    }

    retry(id) {
        return this.tasks.serial(async () => {
            const task = this.tasks.find(id);
            if (task.column !== "review") throw new AppError(409, "pull_request_column", "Переместите подтверждённую карточку в колонку «На проверке» перед повтором.");
            return this.ensurePullRequest(task);
        });
    }

    async ensurePullRequest(task) {
        if (task.pullRequest?.status === "created" && task.pullRequest.url) return task;
        try {
            if (!task.projectId || !task.branch || task.state !== "branch_created" || !task.confirmedAt) {
                throw new AppError(409, "pull_request_task", "Сначала подтвердите карточку и создайте её GitHub-ветку.");
            }
            const project = this.projects.find(task.projectId);
            const github = await this.projects.context(task.projectId, task);

            // Сначала проверяем GitHub: после сетевого тайм-аута запрос мог уже сохраниться.
            let pullRequest = await github.findOpenPullRequest(task.branch, project.baseBranch);
            if (!pullRequest) {
                try {
                    pullRequest = await github.createPullRequest({
                        head: task.branch,
                        base: project.baseBranch,
                        title: task.title,
                        body: `${task.description || task.input}\n\nСоздано из карточки Task Manager · ${task.id}`
                    });
                } catch (error) {
                    // При гонке или потере ответа подхватываем уже созданный PR.
                    pullRequest = await github.findOpenPullRequest(task.branch, project.baseBranch).catch(() => null);
                    if (!pullRequest) throw error;
                }
            }
            return this.tasks.save(task, {
                pullRequest: { status: "created", number: pullRequest.number, url: pullRequest.url, error: null },
                error: null
            });
        } catch (error) {
            const safe = publicError(error);
            if (error.upstreamStatus === 422) {
                safe.code = "pull_request_no_changes";
                safe.message = "GitHub не создал PR. Проверьте, что ветка существует и содержит изменения относительно базовой ветки, затем повторите.";
            }
            return this.tasks.save(task, { pullRequest: { ...(task.pullRequest || {}), status: "error", error: safe }, error: safe });
        }
    }
}

module.exports = { PullRequestService };
