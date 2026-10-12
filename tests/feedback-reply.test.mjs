import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../deploy/watchdog/feedback.js', import.meta.url), 'utf8');
const replyUrl = runInNewContext(`${script}\nfeedbackReplyUrl`, {
  $: () => ({ addEventListener() {} }),
  fetch: () => new Promise(() => {}),
  URLSearchParams,
  setInterval() {},
});

test('feedback replies prefill one recipient, the feedback number and the complete editable note', () => {
  const note = '您好，问题已处理。\n参数 A&B + 50% #1?\r第二段\r\n<script>保留原文</script>';
  const url = new URL(replyUrl({ id: 42, email: ' reader+tag@example.invalid ', note }));
  assert.equal(url.protocol, 'mailto:');
  assert.equal(decodeURIComponent(url.pathname), 'reader+tag@example.invalid');
  assert.equal(url.searchParams.get('subject'), 'FilmTechNews 用户反馈回复｜反馈编号 #42');
  assert.ok(url.searchParams.get('body').startsWith('FilmTechNews 用户反馈回复｜反馈编号 #42\r\n\r\n' + note.replace(/\r\n|\r|\n/g, '\r\n') + '\r\n\r\n感谢反馈！\r\n\r\n----- 原始用户反馈 -----\r\n'));
  assert.deepEqual([...url.searchParams.keys()], ['subject', 'body']);
  assert.equal(url.hash, '');
});

test('feedback without a usable single email address cannot create a reply', () => {
  for (const email of [null, undefined, '', ' ', 'not-an-email', 'a@example.invalid,b@example.invalid',
    'a@example.invalid;b@example.invalid', 'a@example.invalid\r\nBcc:b@example.invalid', '<a@example.invalid>']) {
    assert.equal(replyUrl({ id: 1, email, note: '处理备注' }), null);
  }
});

test('address metacharacters cannot inject extra mail headers or fragments', () => {
  const email = 'reader?bcc=other@example.invalid';
  const url = new URL(replyUrl({ id: 2, email, note: '备注&bcc=other@example.invalid' }));
  assert.equal(decodeURIComponent(url.pathname), email);
  assert.deepEqual([...url.searchParams.keys()], ['subject', 'body']);
});

test('an absent note leaves reply space above the original quote and never changes feedback state', () => {
  const feedback = { id: 3, email: 'reader@example.invalid', note: null, status: 'resolved' };
  const before = { ...feedback };
  assert.ok(new URL(replyUrl(feedback)).searchParams.get('body').startsWith('FilmTechNews 用户反馈回复｜反馈编号 #3\r\n\r\n\r\n\r\n感谢反馈！\r\n\r\n----- 原始用户反馈 -----\r\n'));
  assert.deepEqual(feedback, before);
});

test('the quote includes the original submission time in Beijing, the page and all feedback lines', () => {
  const feedback = {
    id: 42, email: 'reader@example.invalid', note: '您好，问题已处理。',
    created_at: '2026-10-01T03:04:10.000Z', page_url: 'https://example.invalid/page?a=1&b=2#detail',
    content: '第一段 A&B + 50%\r\n\r\n第二段 <script>原文</script>\r末行',
  };
  const body = new URL(replyUrl(feedback)).searchParams.get('body');
  assert.equal(body, [
    'FilmTechNews 用户反馈回复｜反馈编号 #42', '', '您好，问题已处理。', '', '感谢反馈！', '', '----- 原始用户反馈 -----', '> 反馈编号：#42',
    '> 提交时间：2026/10/1 11:04:10（北京时间，UTC+08:00）', '> 联系邮箱：reader@example.invalid',
    '> 相关页面：https://example.invalid/page?a=1&b=2#detail', '> ', '> 意见内容：',
    '> 第一段 A&B + 50%', '> ', '> 第二段 <script>原文</script>', '> 末行',
  ].join('\r\n'));
});

test('long original feedback remains complete and missing metadata is not invented', () => {
  const content = '完整意见'.repeat(1248) + '\n最后一行';
  const body = new URL(replyUrl({ id: 1, email: 'reader@example.invalid', content, created_at: 'invalid' })).searchParams.get('body');
  assert.ok(body.endsWith('> ' + content.replace('\n', '\r\n> ')));
  assert.ok(body.includes('> 提交时间：未提供'));
  assert.ok(!body.includes('相关页面：'));
});
