const { AppError } = require("./errors");
const { readJson } = require("./http-json");

function createPool(config, { fetchFn = fetch, logger = (entry) => console.info(JSON.stringify(entry)), now = Date.now } = {}) {
    const intervalMs = config.healthIntervalMs ?? 30000;
    const healthTimeoutMs = config.healthTimeoutMs ?? 3000;
    const servers = config.endpoints.map((endpoint, index) => ({ endpoint, id: index + 1, active: 0, healthy: false, checked: false, epoch: 0, lastUsed: 0 }));
    let sequence = 0;
    let checking;
    let closed = false;
    const controllers = new Set();
    function log(event, server, extra = {}) {
        try { logger({ component: "llm_pool", event, ...(server ? { server: server.id } : {}), ...extra }); } catch { /* Логирование не прерывает генерацию. */ }
    }
    function health(server, healthy, reason) {
        if (!server.checked || server.healthy !== healthy) log(healthy ? "server_available" : "server_unavailable", server, { reason });
        server.checked = true;
        server.healthy = healthy;
    }
    async function checkOne(server) {
        const epoch = server.epoch;
        const controller = new AbortController();
        controllers.add(controller);
        const timer = setTimeout(() => controller.abort(), healthTimeoutMs);
        try {
            const url = new URL(server.endpoint);
            url.pathname = url.pathname.replace(/\/chat\/completions$/, "/models");
            const response = await fetchFn(url.toString(), { method: "GET", redirect: "error", signal: controller.signal, headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {} });
            if (!response.ok) { await response.body?.cancel(); throw new Error("http"); }
            const data = await readJson(response.body, 262144);
            if (epoch === server.epoch && !closed) health(server, Array.isArray(data?.data) && data.data.some((model) => model?.id === config.model), "models");
        } catch { if (epoch === server.epoch && !closed) health(server, false, "health_check"); }
        finally { clearTimeout(timer); controllers.delete(controller); }
    }
    function check() {
        if (closed) return Promise.resolve();
        if (!checking) checking = Promise.all(servers.map(checkOne)).finally(() => { checking = null; });
        return checking;
    }
    // Первый запрос проверяет модель сразу; далее пул проверяется по таймеру. Одиночный прежний клиент сюда не входит.
    const timer = setInterval(() => { check().catch(() => {}); }, intervalMs);
    timer.unref?.();
    async function run(operation, budgetMs) {
        const deadline = now() + budgetMs;
        if (closed) throw new AppError(503, "llm_pool_closed", "Подключение к ИИ остановлено.");
        if (servers.some((server) => !server.checked)) {
            let waitTimer;
            try { await Promise.race([check(), new Promise((resolve) => { waitTimer = setTimeout(resolve, Math.max(1, deadline - now())); })]); }
            finally { clearTimeout(waitTimer); }
        }
        const tried = new Set();
        while (tried.size < servers.length && now() < deadline) {
            const available = servers.filter((server) => server.healthy && !tried.has(server.id));
            available.sort((a, b) => a.active - b.active || a.lastUsed - b.lastUsed || a.id - b.id);
            const server = available[0];
            if (!server) break;
            tried.add(server.id);
            const remaining = Math.max(1, deadline - now());
            const hasBackup = servers.some((item) => item.healthy && !tried.has(item.id));
            const attemptMs = Math.max(1, Math.min(config.attemptTimeoutMs ?? (hasBackup ? Math.floor(remaining / 2) : remaining), remaining));
            const controller = new AbortController();
            controllers.add(controller);
            const timeout = setTimeout(() => controller.abort(), attemptMs);
            server.active++;
            server.lastUsed = ++sequence;
            log("selected", server, { active: server.active, attempt: tried.size });
            try {
                return await operation(server.endpoint, controller.signal);
            } catch (error) {
                const transient = controller.signal.aborted || ["llm_timeout", "llm_unavailable"].includes(error.code) || error.retryable === true;
                log("request_error", server, { reason: controller.signal.aborted ? "timeout" : transient ? "temporary" : "response", ...(error.httpStatus ? { httpStatus: error.httpStatus } : {}) });
                if (!transient) throw error;
                server.epoch++;
                health(server, false, "request_failed");
                if (closed) break;
                log("failover", server, { remainingServers: servers.filter((item) => item.healthy && !tried.has(item.id)).length });
            } finally {
                clearTimeout(timeout);
                controllers.delete(controller);
                server.active--;
            }
        }
        throw new AppError(503, "llm_pool_unavailable", "Серверы ИИ недоступны, не загрузили нужную модель или не ответили вовремя. Ответы сохранены; повторите подготовку позже.");
    }
    return { run, check, status: () => servers.map(({ id, active, healthy, checked }) => ({ id, active, healthy, checked })), close() { closed = true; clearInterval(timer); for (const controller of controllers) controller.abort(); } };
}

module.exports = { createPool };
