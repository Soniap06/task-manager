const assert = require("node:assert/strict");
const { test } = require("node:test");
const average = require("./average.cjs");

test("Аргумент null вызывает TypeError", () => assert.throws(() => average(null), TypeError));
test("Для пустого массива результат равен нулю", () => assert.equal(average([]), 0));
