import assert from "node:assert/strict";
import { test } from "node:test";
import { summaryParts } from "../app/lib/summary-links.ts";

test("summary links preserve surrounding text and multiple destinations", () => {
  assert.deepEqual(summaryParts("全文翻译：[塑造视效未来的工具](https://blog.lumenghe.com/2026/10/07/the-tools-shaping-the-future-of-vfx/)；[原文](https://vfxvoice.com/)。"), [
    { text: "全文翻译：" },
    { text: "塑造视效未来的工具", href: "https://blog.lumenghe.com/2026/10/07/the-tools-shaping-the-future-of-vfx/" },
    { text: "；" },
    { text: "原文", href: "https://vfxvoice.com/" },
    { text: "。" },
  ]);
});

test("unsafe and malformed links and raw HTML remain literal summary text", () => {
  for (const text of ["原摘要 **术语** <img src=x onerror=alert(1)>", "[危险](javascript:alert(1))", "[数据](data:text/html,test)", "[无效](https://)", "[凭据](https://user:password@example.com/)"]) {
    assert.deepEqual(summaryParts(text), [{ text }]);
  }
  assert.deepEqual(summaryParts("[危险](javascript:alert(1)) [安全](https://example.com/)"), [
    { text: "[危险](javascript:alert(1)) " }, { text: "安全", href: "https://example.com/" },
  ]);
});
