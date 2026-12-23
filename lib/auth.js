const { createHmac, timingSafeEqual, scrypt } = require("node:crypto");
const { promisify } = require("node:util");
const { AppError } = require("./errors");

const sofiaUsername = "Soniap06";
const hashPattern = /^[a-f0-9]{32}:[a-f0-9]{64}$/;
const deriveKey = promisify(scrypt);

function safeEqual(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    return a.length === b.length && timingSafeEqual(a, b);
}

async function matchesSofiaPassword(password, hash) {
    const [salt, expected] = hash.split(":");
    const key = await deriveKey(password, Buffer.from(salt, "hex"), 32);
    return safeEqual(key.toString("hex"), expected);
}

function readTeamAccounts(settings) {
    if (!settings) return [];
    try { return JSON.parse(settings); } catch {
        throw new AppError(500, "team_accounts", "Проверьте синтаксис JSON в TEAM_ACCOUNTS.");
    }
}

function createAuth({ username = "", password = "", secret = "", secure = false, sofiaPasswordHash = "", teamAccounts = [] } = {}) {
    const secureFlag = secure ? "; Secure" : "";
    const enabled = Boolean(username || password || secret);
    const configured = Boolean(username && password && secret.length >= 32);
    const sign = (value) => createHmac("sha256", secret).update(value).digest("hex");
    const sofiaVersion = sofiaPasswordHash ? sign(sofiaPasswordHash) : "";
    const accounts = new Map();
    const logins = new Set([username.toLowerCase(), sofiaUsername.toLowerCase()]);
    const invalidAccounts = () => new AppError(500, "team_accounts", "Для TEAM_ACCOUNTS настройте основной вход, уникальные логины, ID сотрудников и хеши паролей.");
    if (!Array.isArray(teamAccounts) || (teamAccounts.length && !configured)) throw invalidAccounts();
    for (const account of teamAccounts) {
        if (!account || typeof account.username !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(account.username) ||
            logins.has(account.username.toLowerCase()) ||
            typeof account.employeeId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(account.employeeId) ||
            (account.projectId !== undefined && (typeof account.projectId !== "string" ||
                !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(account.projectId))) ||
            typeof account.passwordHash !== "string" || !hashPattern.test(account.passwordHash)) {
            throw invalidAccounts();
        }
        logins.add(account.username.toLowerCase());
        accounts.set(account.username, { ...account, version: sign(JSON.stringify([account.employeeId, account.passwordHash])) });
    }

    function session(request) {
        if (!configured) return null;
        try {
            const pair = (request.headers.cookie || "").split(";").map((item) => item.trim()).find((item) => item.startsWith("tm_session="));
            const token = pair ? decodeURIComponent(pair.slice(11)) : "";
            const index = token.lastIndexOf(".");
            if (index < 1 || !safeEqual(token.slice(index + 1), sign(token.slice(0, index)))) return null;
            const data = JSON.parse(Buffer.from(token.slice(0, index), "base64url").toString());
            if (!Number.isFinite(data.exp) || data.exp <= Date.now()) return null;
            if (data.username === username) return data;
            if (data.username === sofiaUsername) return sofiaVersion && data.version === sofiaVersion ? data : null;
            const account = accounts.get(data.username);
            return account && data.version === account.version ? data : null;
        } catch { return null; }
    }
    return {
        enabled,
        teamEmployeeId(username) { return accounts.get(username)?.employeeId; },
        teamProjectId(username) { return accounts.get(username)?.projectId; },
        status(request) { return { enabled, configured, authenticated: Boolean(session(request)), username: session(request)?.username || null }; },
        require(request) {
            if (!enabled) return;
            if (!configured) throw new AppError(503, "auth_configuration", "Настройте DEMO_USERNAME, DEMO_PASSWORD и SESSION_SECRET (не менее 32 символов) в .env.");
            const user = session(request);
            if (!user) throw new AppError(401, "authentication", "Требуется вход.");
            return user.username;
        },
        async login(body) {
            if (!configured) throw new AppError(503, "auth_configuration", "Вход не настроен. Заполните DEMO_USERNAME, DEMO_PASSWORD и SESSION_SECRET в .env.");
            const invalid = () => new AppError(401, "credentials", "Неверный логин или пароль.");
            if (typeof body.username !== "string" || typeof body.password !== "string") throw invalid();
            const account = accounts.get(body.username);
            const sofia = Boolean(sofiaVersion && body.username === sofiaUsername);
            const passwordHash = sofia ? sofiaPasswordHash : account?.passwordHash;
            const version = sofia ? sofiaVersion : account?.version;
            if (passwordHash) {
                if (!await matchesSofiaPassword(body.password, passwordHash)) throw invalid();
            } else if (!safeEqual(body.username, username) || !safeEqual(body.password, password)) {
                throw invalid();
            }
            const payload = Buffer.from(JSON.stringify({
                username: body.username, exp: Date.now() + 8 * 60 * 60 * 1000,
                ...(version ? { version } : {})
            })).toString("base64url");
            return `tm_session=${payload}.${sign(payload)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secureFlag}`;
        },
        logout() { return `tm_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`; }
    };
}

module.exports = { createAuth, readTeamAccounts, safeEqual, sofiaUsername, hashPattern, matchesSofiaPassword };
