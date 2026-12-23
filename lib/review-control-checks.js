const expectedAverage = require("../examples/ai-test-demo/average.cjs");
const { MAX_COMMENTS, addedLines } = require("./code-review");

const demoRepository = "karinalien/team-demo";
const demoFile = "average.js";
const averageInputs = [[2, 4], [], [5], [-5, 2]];
const returnExpression = /^return sum \/ (?:values\.length|\(values\.length \+ ([1-9]\d?)\));$/;

async function reviewControlChecks(github, files, headSha) {
    const file = files.find(({ filename }) => filename === demoFile);
    if (!file || `${github.config.owner}/${github.config.repo}`.toLowerCase() !== demoRepository) return [];

    // Interpret only this fully recognized exercise. Never execute code from a PR.
    const [source] = await github.readFilesAtCommit("", [demoFile], headSha, { optional: [demoFile] }).catch((error) => {
        if (error.code === "test_file") return [null];
        throw error;
    });
    if (source === null) return [];
    const lines = source.split(/\r?\n/).map((text, index) => ({ text: text.trim(), line: index + 1 })).filter(({ text }) => text);
    if (lines.length !== 6 || lines[0].text !== "function average(values) {" ||
        lines[1].text !== "if (values.length === 0) return 0;" ||
        lines[2].text !== "const sum = values.reduce((total, value) => total + value, 0);" ||
        lines[4].text !== "}" || lines[5].text !== "module.exports = { average };") return [];

    const { text, line } = lines[3];
    const expression = text.match(returnExpression);
    if (!expression || !addedLines(file.patch).some((entry) => entry.line === line && entry.code.trim() === text)) return [];
    const offset = Number(expression[1] || 0);
    return averageInputs.map((values) => ({
        path: demoFile, line, function: "average", args: [values],
        actual: values.length ? values.reduce((sum, value) => sum + value, 0) / (values.length + offset) : 0,
        expected: expectedAverage(values)
    }));
}

function applyReviewControlChecks(comments, checks) {
    if (!checks.length) return comments;
    const { path, line } = checks[0];
    const result = comments.filter((item) => item.path !== path || item.line !== line);
    const mismatch = checks.find(({ actual, expected }) => actual !== expected);
    if (mismatch) {
        const call = `${mismatch.function}(${mismatch.args.map((arg) => JSON.stringify(arg)).join(", ")})`;
        result.unshift({
            path, line, severity: "bug", problem: "Неверный знаменатель при расчёте среднего",
            explanation: `Для ${call} фактически получается ${mismatch.actual}, а ожидаемый результат — ${mismatch.expected}. Сумму нужно делить на количество элементов массива.`
        });
    }
    return result.slice(0, MAX_COMMENTS);
}

module.exports = { reviewControlChecks, applyReviewControlChecks };
