// Language-independent facts and conservative Russian lexical comparisons.
// These are guards, not a proof of semantic equivalence.
const stop = new Set("нужно нужен нужна нужны необходимо требуется следует должен должна должны ли как какой какая какое какие что где когда это для при после перед если или будет быть у в на и а с по от до из во со об про нам мне можно надо чтобы делать сделать реализовать добавить пользователь пользователю системой систем система".split(" "));
function terms(text) {
    return [...new Set((text.toLocaleLowerCase("ru").replace(/ё/g, "е").match(/[\p{L}]+/gu) || [])
        .filter((word) => word.length > 2 && !stop.has(word))
        .map((word) => word.length > 5 ? word.replace(/(?:иями|ами|ями|ого|ему|ому|ить|ать|ять|ется|ются|ение|ения|ений|ость|ости|овать|ировать|ах|ях|ой|ый|ий|ая|ое|ые|ие|ов|ев|ам|ям|ом|ем|ы|а|я|у|ю|е|и)$/u, "") : word))];
}
function lexicalRepeat(question, history) {
    const current = terms(question);
    if (current.length < 3) return false;
    return history.some(({ question: previous, answer }) => {
        if (!answer?.trim() || /не знаю|не определ|не реш|не относится/iu.test(answer)) return false;
        const prior = terms(previous);
        const shared = current.filter((word) => prior.includes(word)).length;
        return shared >= 3 && shared / Math.max(current.length, prior.length) >= 0.8;
    });
}

function csvFieldTerms(text) {
    // Field names can move from an imperative sentence into a descriptive list.
    return terms(text
        .replace(/(?<!\p{L})дат(?:а|ы|е|у|ой|ою)(?!\p{L})/giu, "дата")
        .replace(/(?<!\p{L})названи(?:е|я|ю|ем|и)(?!\p{L})/giu, "название")
        .replace(/(?<!\p{L})привыч(?:ка|ки|ку|ке|кой|кою|ек|кам|ками|ках)(?!\p{L})/giu, "привычка"));
}

const emptyCsvList = /пуст\p{L}*\s+(?:список|списк|выборк)|(?:список|выборка)\s+(?:привычек\s+)?пуст|(?:нет|без|отсутстви[еи])\s+(?:запис|привычек)/iu;
const headersOnly = /(?:только|лишь)\s+(?:строк\p{L}*\s+)?заголовк|остав\p{L}*\s+строк\p{L}*\s+заголовк/iu;

function csvRequirements(input, clarifications) {
    if (!/\bCSV\b/iu.test(input)) return null;
    const decision = clarifications.findLast(({ question }) => /(?:какие|перечисл)/iu.test(question) && /(?:поля|колонк|столбц)/iu.test(question));
    if (!decision?.answer?.trim()) return null;
    const list = decision.answer.trim().split(/[.!?;\n]/u)[0]
        .replace(/^(?:включить|включать|выгрузить|выгружать|экспортировать|добавить)\s+(?:в\s+(?:выгрузку|экспорт|CSV)\s+)?/iu, "")
        .replace(/^(?:поля|колонки|столбцы)\s*[:—]\s*/iu, "");
    const labels = list.split(/\s*,\s*|\s+и\s+/iu);
    const explicitFields = labels.length >= 2 && labels.length <= 8 && labels.every((label) =>
        /^[\p{L}\p{N}_ -]{1,35}$/u.test(label) && !/(?:^|\s)(?:не|без|или|кроме|только|возможно)(?:\s|$)/iu.test(label) && csvFieldTerms(label).length > 0);
    return {
        fields: explicitFields ? labels : [],
        encoding: /\bUTF-?8\b/iu.test(decision.answer) ? "UTF-8" : null,
        headersOnlyWhenEmpty: decision.answer.split(/[.!?;\n]/u).some((part) => emptyCsvList.test(part) && headersOnly.test(part))
    };
}

function csvIssues(description, input, clarifications) {
    const requirements = csvRequirements(input, clarifications);
    if (!requirements) return [];
    const words = new Set(csvFieldTerms(description));
    const missing = requirements.fields.filter((label) => !csvFieldTerms(label).every((word) => words.has(word)));
    const issues = [];
    if (missing.length) issues.push({ question: "description", reason: `Перечислите согласованные поля CSV в описании. Потеряно: ${missing.join(", ")}.` });
    if (requirements.encoding && !/\bUTF-?8\b/iu.test(description)) {
        issues.push({ question: "description", reason: "Укажите согласованную кодировку CSV UTF-8." });
    }
    if (requirements.headersOnlyWhenEmpty && !description.split(/[.!?;\n]/u).some((part) => emptyCsvList.test(part) && /заголовк/iu.test(part))) {
        issues.push({ question: "description", reason: "Опишите согласованный результат для пустого списка: только заголовки CSV." });
    }
    return issues;
}

function factIssues(description, input, clarifications) {
    const evidence = [input, ...clarifications.map(({ answer }) => answer || "")].join("\n");
    const issues = csvIssues(description, input, clarifications);
    // Preserve decimal values as one fact, and never borrow numbers from questions.
    const numbers = (text) => text.replace(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/gu, "").match(/\d+(?:[.,]\d+)?/g) || [];
    const known = new Set(numbers(evidence));
    for (const value of new Set(numbers(description))) {
        if (!known.has(value)) issues.push({ question: "description", reason: `Число ${value} не подтверждено исходным запросом или ответами.` });
    }
    const primary = input.split(/[.!?;\n]/u)[0].trim();
    const primaryTerms = terms(primary);
    if (/^(?:добавить|реализовать|создать|настроить|обновить|исправить)\s/iu.test(primary) && primary.length <= 160 && primaryTerms.length >= 2 && primaryTerms.length <= 5 && !/\d|вместо|или/iu.test(primary)) {
        const outputTerms = terms(description);
        const missing = primaryTerms.filter((word) => !outputTerms.includes(word));
        if (missing.length) issues.push({ question: "description", reason: `В описании потеряна часть исходной цели «${primary}». Сохраните её полностью, а не только последнее уточнение.` });
    }
    const timeValues = (text) => [...text.matchAll(/(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!\d)/gu)].map((match) => `${Number(match[1])}:${match[2]}`);
    const clearTimeEvidence = [input, ...clarifications.map(({ answer }) => answer || "")].filter((text) => !/не знаю|не определ|не реш|не\s+\d{1,2}:/iu.test(text));
    const agreedTimes = new Set(clearTimeEvidence.flatMap(timeValues));
    const knownTimes = new Set(timeValues(evidence));
    if (timeValues(description).some((value) => !knownTimes.has(value))) issues.push({ question: "description", reason: "В описании добавлено неподтверждённое время." });
    if (agreedTimes.size === 1 && !timeValues(description).includes([...agreedTimes][0])) {
        issues.push({ question: "description", reason: "Потеряно явно указанное время. Сохраните время и его контекст из исходного запроса/ответов." });
    }
    const clauses = description.split(/[.!?;\n]+/u);
    const negative = /(?:^|[^\p{L}])(?:не|без)(?:$|[^\p{L}])|исключ|запрещ/iu;
    for (const pattern of [/\bUI\b|интерфейс/iu, /авторизац/iu, /(?:^|[^\p{L}])БД(?:$|[^\p{L}])|баз[ауые] данных/iu]) {
        let forbidChange = false;
        let explicitlyAllowed = false;
        for (const clause of evidence.split(/[.!?;\n]+/u)) {
            if (!pattern.test(clause)) continue;
            if (/не менять|не изменять|без изменени/iu.test(clause)) { forbidChange = true; explicitlyAllowed = false; }
            else if (/(?:теперь|разреш|можно).{0,30}(?:менять|изменять)|(?:менять|изменять).{0,30}(?:теперь можно|разрешено)/iu.test(clause)) { forbidChange = false; explicitlyAllowed = true; }
        }
        if (explicitlyAllowed && clauses.some((clause) => pattern.test(clause) && /не менять|не изменять|без изменени/iu.test(clause))) {
            issues.push({ question: "description", reason: "Описание вернуло старый запрет после явного разрешения пользователя. Сохраните последнее согласованное изменение." });
        }
        if (forbidChange && !clauses.some((clause) => pattern.test(clause) && negative.test(clause))) {
            issues.push({ question: "description", reason: "Потерян явный запрет менять интерфейс, авторизацию или базу данных. Сохраните исходное ограничение." });
        }
    }
    const latestDecisions = new Map();
    for (const item of clarifications) {
        const topic = terms(item.question);
        // A clear latest yes/no replaces the previous decision on the same single topic.
        if (topic.length === 1 && /^(?:нуж|требуе|добав|поддерж|разреш)/iu.test(item.question.trim()) && /^(?:да|нет)(?:[,.!\s]|$)/iu.test(item.answer?.trim() || "")) {
            latestDecisions.set(topic[0], item);
        }
    }
    for (const [topic, { question, answer }] of latestDecisions) {
        if (!/^нет(?:[,.!\s]|$)/iu.test(answer.trim())) continue;
        for (const clause of clauses) {
            if (terms(clause).includes(topic) && !/(?:^|[^\p{L}])(?:не|без)(?:$|[^\p{L}])|исключ|запрещ/iu.test(clause)) {
                issues.push({ question: "description", reason: `Условие противоречит ответу «Нет» на вопрос: ${question}` });
                break;
            }
        }
    }
    return issues;
}
module.exports = { terms, lexicalRepeat, factIssues, csvRequirements };
