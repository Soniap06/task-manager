const { AppError } = require("./errors");

const MAX_FILES = 50;
const MAX_DIFF_CHARS = 50_000;
const MAX_COMMENTS = 25;
const generatedPath = /(?:^|\/)(?:dist|build|coverage|vendor|node_modules|\.next|\.turbo)(?:\/|$)|(?:\.min\.(?:js|css)$)|(?:\.lock$)|(?:\.map$)/i;

function safePath(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 500 && !value.startsWith("/") &&
        !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === "..");
}

function addedLines(patch) {
    const lines = [];
    let right = null;
    for (const line of String(patch || "").split("\n")) {
        const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunk) { right = Number(hunk[1]); continue; }
        if (right === null || line.startsWith("\\")) continue;
        if (line.startsWith("+")) lines.push({ line: right++, code: line.slice(1) });
        else if (line.startsWith(" ")) right++;
    }
    return lines;
}

function changedLines(patch) {
    return new Set(addedLines(patch).map(({ line }) => line));
}

function selectDiff(files) {
    if (!Array.isArray(files)) throw new AppError(502, "review_files", "GitHub вернул некорректный список изменённых файлов.");
    if (files.length > MAX_FILES) return { limited: true, reason: `В PR изменено больше ${MAX_FILES} файлов; автоматическая проверка пропущена.`, files: [], linesByFile: new Map() };
    let excluded = 0;
    const selected = [];
    const linesByFile = new Map();
    let size = 0;
    for (const file of files) {
        if (!safePath(file?.filename) || generatedPath.test(file.filename) || typeof file.patch !== "string") { excluded++; continue; }
        size += file.patch.length;
        if (size > MAX_DIFF_CHARS) return { limited: true, reason: `Изменения превышают лимит ${MAX_DIFF_CHARS} символов; автоматическая проверка пропущена.`, files: [], linesByFile: new Map(), excluded };
        const availableLines = changedLines(file.patch);
        if (!availableLines.size) { excluded++; continue; }
        selected.push({ filename: file.filename, patch: file.patch });
        linesByFile.set(file.filename, availableLines);
    }
    if (!selected.length) return { limited: true, reason: "В PR нет поддерживаемых текстовых строк для проверки.", files: [], linesByFile, excluded };
    return { limited: false, reason: excluded ? `Часть изменений пропущена: ${excluded} бинарных или генерируемых файлов.` : "", files: selected, linesByFile, excluded };
}

function validateReview(value, linesByFile) {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !Array.isArray(value.comments) || value.comments.length > MAX_COMMENTS) {
        throw new AppError(502, "review_contract", "ИИ вернул результат review в неверном формате. Проверка не опубликована.");
    }
    const seen = new Set();
    const comments = value.comments.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some((key) => !["path", "line", "severity", "problem", "explanation"].includes(key)) ||
            !safePath(item.path) || !Number.isSafeInteger(item.line) || !["bug", "security", "performance", "maintainability"].includes(item.severity) ||
            typeof item.problem !== "string" || !item.problem.trim() || item.problem.length > 300 ||
            typeof item.explanation !== "string" || !item.explanation.trim() || item.explanation.length > 800 ||
            !linesByFile?.get(item.path)?.has(item.line)) {
            throw new AppError(502, "review_contract", "ИИ указал неверный файл, строку или формат замечания. Проверка не опубликована.");
        }
        const key = `${item.path}:${item.line}`;
        if (seen.has(key)) throw new AppError(502, "review_contract", "ИИ повторил замечание для той же строки. Проверка не опубликована.");
        seen.add(key);
        return { path: item.path, line: item.line, severity: item.severity, problem: item.problem.trim(), explanation: item.explanation.trim() };
    });
    return { comments };
}

const deniesFinding = /(?:^|[.!?]\s+)(?:(?:это|данное|предложенное)\s+)?замечание(?:\s+[^.!?:]{1,60})?\s+не\s+(?:подтверждается|подтверждено|обосновано)(?!\p{L})|(?:поэтому|следовательно|итого),?\s+(?:конкретных\s+)?(?:дефектов|ошибок|проблем)\s+нет(?:[.!?]|$)/iu;

function confirmReviewComments(value, candidates) {
    const decisions = value?.decisions;
    const invalid = () => new AppError(502, "review_verification", "ИИ вернул неверный результат подтверждения замечаний. Ревью не опубликовано.");
    if (!Array.isArray(decisions) || Object.keys(value).length !== 1 || decisions.length > candidates.length) throw invalid();
    const seen = new Set();
    const confirmed = new Map();
    for (const item of decisions) {
        if (!item || Object.keys(item).length !== 3 || !Number.isSafeInteger(item.id) || item.id < 1 ||
            item.id > candidates.length || seen.has(item.id) || !["confirmed", "rejected"].includes(item.verdict) ||
            typeof item.explanation !== "string" || item.explanation.length > 800) throw invalid();
        seen.add(item.id);
        if (item.verdict === "rejected") continue;
        const candidate = candidates[item.id - 1];
        const explanation = item.explanation.trim() || candidate.explanation;
        if (!deniesFinding.test(explanation)) confirmed.set(item.id, { ...candidate, explanation });
    }
    return { comments: candidates.flatMap((_, index) => confirmed.has(index + 1) ? [confirmed.get(index + 1)] : []) };
}

module.exports = { MAX_FILES, MAX_DIFF_CHARS, MAX_COMMENTS, addedLines, changedLines, selectDiff, validateReview, confirmReviewComments };
