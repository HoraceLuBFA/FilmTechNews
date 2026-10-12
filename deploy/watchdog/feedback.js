// Feedback stays behind the same private log login. Render submitted text without HTML interpretation.
const feedbackLabels = { new: "未查看", triaged: "已查看 · 待处理", replied: "已回复", resolved: "已解决", spam: "垃圾信息" };
let feedbackPage = 1, feedbackQuery = "", feedbackFilter = "", feedbackSignature = "", feedbackLoading = false, feedbackReload = false;

function feedbackReplySubject(feedback) {
  return `FilmTechNews 用户反馈回复｜反馈编号 #${feedback.id}`;
}

function feedbackReplyBody(feedback) {
  const submitted = new Date(feedback.created_at ?? '');
  const submittedAt = Number.isFinite(submitted.getTime())
    ? submitted.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + '（北京时间，UTC+08:00）'
    : '未提供';
  const original = [
    `反馈编号：#${feedback.id}`,
    `提交时间：${submittedAt}`,
    `联系邮箱：${feedback.email.trim()}`,
    ...(feedback.page_url ? [`相关页面：${feedback.page_url}`] : []),
    '', '意见内容：', feedback.content ?? '',
  ].join('\n').replace(/\r\n|\r/g, '\n').split('\n').map(line => '> ' + line).join('\n');
  return [feedbackReplySubject(feedback), '', feedback.note ?? '', '', '感谢反馈！', '', '----- 原始用户反馈 -----', original]
    .join('\n').replace(/\r\n|\r|\n/g, '\r\n');
}

function feedbackReplyUrl(feedback) {
  const email = typeof feedback.email === 'string' ? feedback.email.trim() : '';
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) return null;
  const subject = feedbackReplySubject(feedback);
  const body = feedbackReplyBody(feedback);
  return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function feedbackLink(value, label) {
  try {
    const url = new URL(value, location.origin);
    if (!["https:", "http:"].includes(url.protocol)) return text("span", value, "muted");
    const a = text("a", label ?? value); a.href = url.href; a.target = "_blank"; a.rel = "noopener noreferrer"; return a;
  } catch (_) { return text("span", value, "muted"); }
}

async function markFeedbackViewed(feedback, button) {
  button.disabled = true;
  try {
    const response = await fetch(`./api/feedback/${feedback.id}/viewed`, {
      method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: feedback.updated_at }),
    });
    if (!response.ok) throw Error(response.status === 409 ? "反馈已被修改，请刷新后再操作。" : "标记失败，请检查登录状态后重试。");
    await loadFeedback();
  } catch (error) { $('feedback-message').textContent = error.message; $('feedback-message').className = 'warn'; }
  finally { button.disabled = false; }
}

async function loadFeedback() {
  if (feedbackLoading) { feedbackReload = true; return; }
  feedbackLoading = true;
  try {
    const query = new URLSearchParams({ page: String(feedbackPage) });
    if (feedbackQuery) query.set('q', feedbackQuery);
    if (feedbackFilter) query.set('status', feedbackFilter);
    const response = await fetch('./api/feedback?' + query, { cache: 'no-store' });
    if (!response.ok) throw Error();
    const data = await response.json();
    const total = Object.values(data.counts).reduce((sum, value) => sum + value, 0);
    $('feedback-count').textContent = `共 ${total} 条 · ${data.counts.new ?? 0} 条未查看`;
    $('feedback-message').className = 'muted';
    $('feedback-message').textContent = data.rows.length ? '最近读取：' + at(new Date().toISOString()) : '没有符合条件的反馈。';
    $('feedback-page').textContent = '第 ' + data.page + ' 页';
    $('feedback-prev').disabled = data.page <= 1;
    $('feedback-next').disabled = !data.hasMore;
    const signature = JSON.stringify(data);
    if (signature !== feedbackSignature) {
      const fragment = document.createDocumentFragment();
      for (const feedback of data.rows) {
        const card = text('article', '', 'feedback-card'); card.dataset.feedbackId = feedback.id;
        const head = text('div', '', 'feedback-meta');
        head.append(text('span', '#' + feedback.id), text('span', feedbackLabels[feedback.status] ?? feedback.status, feedback.status === 'new' ? 'ok' : 'muted'), text('time', at(feedback.created_at), 'muted'));
        card.append(head, text('p', feedback.content, 'feedback-content'));
        if (feedback.email) card.append(text('p', '联系方式：' + feedback.email, 'muted'));
        if (feedback.page_url) { const p = text('p', '相关页面：'); p.append(feedbackLink(feedback.page_url)); card.append(p); }
        if (feedback.note) card.append(text('p', '处理备注：' + feedback.note, 'feedback-content muted'));
        if (feedback.screenshot === 'local') {
          const path = `./api/feedback/${feedback.id}/screenshot`;
          const a = feedbackLink(new URL(path, location.href).href, '');
          const image = document.createElement('img'); image.src = path; image.alt = '用户提交的反馈截图'; image.loading = 'lazy'; image.className = 'feedback-image'; a.append(image); card.append(a);
        } else if (feedback.screenshot === 'feishu') card.append(text('p', '截图已转存至原内部反馈渠道。', 'muted'));
        else if (feedback.screenshot === 'gone') card.append(text('p', '原截图已不可用。', 'muted'));
        const actions = text('div', '', 'feedback-controls');
        const replyUrl = feedbackReplyUrl(feedback);
        if (replyUrl) {
          const reply = text('a', '回复邮件', 'feedback-reply'); reply.href = replyUrl;
          reply.title = '打开默认邮件应用，正文预填处理备注，下方引用原反馈及提交时间，均可编辑；请确认使用 lumenghe@bfa.edu.cn 发件。';
          actions.append(reply);
        } else {
          const reply = text('button', '回复邮件'); reply.type = 'button'; reply.disabled = true;
          reply.title = feedback.email ? '联系方式不是可用的邮箱地址。' : '用户未填写邮箱，无法回复邮件。';
          actions.append(reply);
        }
        if (feedback.status === 'new') {
          const button = text('button', '标为已查看'); button.type = 'button';
          button.addEventListener('click', () => markFeedbackViewed(feedback, button)); actions.append(button);
        }
        card.append(actions);
        fragment.append(card);
      }
      $('feedback-list').replaceChildren(fragment); feedbackSignature = signature;
    }
  } catch (_) {
    $('feedback-message').textContent = '反馈读取失败，请刷新或检查登录状态；已加载的内容仍保留。'; $('feedback-message').className = 'warn';
  } finally {
    feedbackLoading = false;
    if (feedbackReload) { feedbackReload = false; void loadFeedback(); }
  }
}

$('feedback-search').addEventListener('submit', (event) => {
  event.preventDefault(); feedbackQuery = $('feedback-query').value.trim(); feedbackFilter = $('feedback-filter').value; feedbackPage = 1; void loadFeedback();
});
$('feedback-refresh').addEventListener('click', () => void loadFeedback());
$('feedback-filter').addEventListener('change', () => $('feedback-search').requestSubmit());
$('feedback-prev').addEventListener('click', () => { feedbackPage = Math.max(1, feedbackPage - 1); void loadFeedback(); });
$('feedback-next').addEventListener('click', () => { feedbackPage += 1; void loadFeedback(); });
void loadFeedback(); setInterval(loadFeedback, 60000);
