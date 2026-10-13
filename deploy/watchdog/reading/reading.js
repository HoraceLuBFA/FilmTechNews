// Private workbench: stored text only, explicit PATCH commands, no polling or model calls.
'use strict';
const $ = id => document.getElementById(id);
const decisionNames = { select: '该选', reject: '不该选', either: '两可' };
const basisNames = { full: '已抓取正文', summary: '中文摘要', original: '原文网站' };
const state = { sample: null, queue: null, lastUndo: null, tab: 'read', body: 'full', page: 1, run: null, busy: false, categories: new Map() };
const commands = new Map();
let loadSequence = 0;
const node = (tag, value, cls) => { const n = document.createElement(tag); n.textContent = value ?? ''; if (cls) n.className = cls; return n; };
const at = value => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未提供';
const pct = v => typeof v === 'number' && Number.isFinite(v) ? (v * 100).toFixed(1) + '%' : '—';
const categoryName = v => state.categories.get(v) ?? v ?? '未分类';
function message(value, error = false) { $('message').textContent = value; $('message').className = error ? 'error' : ''; }
function commandId(name) { if (!commands.has(name)) commands.set(name, crypto.randomUUID()); return commands.get(name); }
async function api(path, body) {
  const response = await fetch('../api/reading/' + path, { cache: 'no-store', credentials: 'same-origin',
    ...(body === undefined ? {} : { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Error(data?.detail ?? (response.status === 401 || response.status === 403 ? '登录状态或访问权限已失效，请重新打开运行日志。' : '读取失败，请稍后重试。'));
  return data;
}
async function perform(fn) {
  if (state.busy) return;
  state.busy = true; document.body.setAttribute('aria-busy', 'true'); renderNavigation();
  try { return await fn(); }
  catch (error) { message(error.message || '操作失败，当前输入仍保留。', true); }
  finally { state.busy = false; document.body.removeAttribute('aria-busy'); renderNavigation(); }
}
function button(label, fn, cls) {
  const b = node('button', label, cls); b.type = 'button'; b.addEventListener('click', () => perform(fn)); return b;
}
function safeLink(value, label) {
  const a = node('a', label);
  try { const u = new URL(value, location.href); if (!['http:', 'https:'].includes(u.protocol)) return node('span', label);
    a.href = u.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
  } catch (_) { return node('span', label); }
}
function saveDraft() {
  if (!state.sample) return;
  try { sessionStorage.setItem('reading-draft:' + state.sample.id, JSON.stringify({ version: state.sample.version, reason: $('reason').value, basis: $('basis').value })); } catch (_) {}
}
function clearDraft(id) { try { sessionStorage.removeItem('reading-draft:' + id); } catch (_) {} }
function hasDraft() {
  const s = state.sample; if (!s) return false;
  const basis = s.version === 0 ? (s.snapshot.bodyStatus === 'ok' && s.snapshot.material.bodyOriginal ? 'full' : 'summary') : s.basis;
  return $('reason').value !== s.reason || $('basis').value !== basis;
}
function canNavigate() { return !hasDraft() || window.confirm('这篇文章的理由或阅读依据尚未保存。仍然离开？当前草稿会保留在此设备。'); }
function updateUrl() {
  const u = new URL(location.href); u.search = '';
  if (state.sample) u.searchParams.set('sample', state.sample.id);
  if (state.queue) u.searchParams.set('queue', state.queue.id);
  if (state.tab !== 'read') u.searchParams.set('tab', state.tab);
  history.replaceState(null, '', u.pathname + u.search);
}
async function tab(name) {
  state.tab = name; document.body.classList.toggle('reading-open', name === 'read' && !!state.sample);
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const key of ['read', 'labels', 'bench', 'correct']) $('tab-' + key).hidden = name !== key;
  updateUrl();
  if (name === 'read' && state.sample) renderSample();
  if (name === 'labels') await loadLabels();
  if (name === 'bench') await loadBench();
  if (name === 'correct') renderCorrection();
}
async function overview() {
  const data = await api('overview');
  state.categories = new Map(data.categories.map(c => [c.key, c.label]));
  const selected = $('category').value;
  $('category').replaceChildren(new Option('全部类别', ''), ...data.categories.map(c => new Option(c.label, c.key))); $('category').value = selected;
  const queueSelection = $('batch-queue').value;
  $('batch-queue').replaceChildren(new Option('全部已标注样本', ''), ...data.queues.map(q => new Option(q.title, q.id))); $('batch-queue').value = queueSelection;
  $('queues').replaceChildren(...data.queues.map(q => button(`${q.title} · 已判 ${q.labelled}/${q.total} · 跳过 ${q.skipped}`, async () => {
    if (canNavigate()) await openQueue(q.id);
  })));
  $('batches').replaceChildren(...data.batches.map(b => {
    const row = node('div', '', 'list-row'); row.append(node('strong', b.title), node('p', `${b.n} 条固定样本 · ${at(b.created_at)}`, 'muted small'));
    const controls = node('div', '', 'controls');
    controls.append(safeLink('../api/reading/batches/' + encodeURIComponent(b.id) + '/export', '导出金标 JSONL'));
    controls.append(button(b.selectbench_run_id ? '查看历史对照' : '对照当前 AI（不调用模型）', async () => {
      const result = b.selectbench_run_id ? { runId: b.selectbench_run_id } : await api(`batches/${b.id}/report`, {});
      await loadBench(); await loadRun(result.runId, true); message('已读取固定材料的历史评分对照，未调用模型。');
    }));
    row.append(controls); return row;
  }));
}
async function openQueue(id) {
  state.queue = await api('queues/' + encodeURIComponent(id));
  const item = state.queue.items[state.queue.position] ?? state.queue.items[0];
  if (!item) throw Error('队列没有可阅读的文章。');
  await openSample(item.sample_id); $('queue-tools').open = false;
}
async function openSample(id) {
  const seq = ++loadSequence, data = await api('samples/' + encodeURIComponent(id));
  if (seq !== loadSequence) return;
  state.sample = data; state.body = data.snapshot.bodyStatus === 'ok' && data.snapshot.material.bodyOriginal ? 'full' : 'summary';
  await tab('read'); $('queue-tools').open = false; updateUrl();
  const first = window.matchMedia('(max-width:820px)').matches ? $('reading-side') : $('reader');
  window.scrollTo({ top: first.getBoundingClientRect().top + window.scrollY - 12, behavior: 'instant' });
}
function renderSample() {
  const s = state.sample; if (!s) return; document.body.classList.add('reading-open');
  const snap = s.snapshot, ai = snap.ai;
  $('reader').hidden = $('reading-side').hidden = $('judge-bar').hidden = false; $('welcome').hidden = true;
  $('source').textContent = snap.material.sourceName + ' · ' + categoryName(snap.category);
  $('revision').textContent = `正文版本 ${s.article_revision} · ${at(snap.material.publishedAt)}`;
  for (const [id, url] of [['original-link', snap.url], ['public-link', '/items/' + s.article_id]]) {
    const a = $(id); try { const u = new URL(url, location.origin); a.hidden = !['https:', 'http:'].includes(u.protocol); if (!a.hidden) a.href = u.href; } catch (_) { a.hidden = true; }
  }
  $('article-title').textContent = snap.title; $('original-title').textContent = snap.material.originalTitle === snap.title ? '' : snap.material.originalTitle;
  $('material-status').textContent = s.currentRevision !== s.article_revision ? `原文现已更新至版本 ${s.currentRevision}。您正在标注已固定的旧版本，后续校准保留这份材料。`
    : snap.bodyStatus === 'ok' ? '已取得原文正文；阅读资料仅供管理员标注使用。' : '正文完整性未确认。可依据中文摘要判断，或打开原文核实后选择“原文网站”。';
  $('reason').value = s.reason; $('basis').value = s.version === 0 ? (state.body === 'full' ? 'full' : 'summary') : s.basis;
  try { const draft = JSON.parse(sessionStorage.getItem('reading-draft:' + s.id) || 'null');
    if (draft) { $('reason').value = draft.reason; $('basis').value = draft.basis; if (draft.version !== s.version) message('服务器已有新标注，此设备的理由草稿仍保留。请核对后再保存。', true); }
  } catch (_) {}
  $('label-state').textContent = s.decision ? `已标注：${decisionNames[s.decision]} · ${basisNames[s.basis]} · ${at(s.updated_at)}` : '这份材料尚未作出判断。';
  $('annotation-tools').open = !window.matchMedia('(max-width:820px)').matches;
  $('ai-panel').open = false;
  $('ai-details').textContent = `原始两次评分：${ai.scores?.join(' / ') ?? '未取得'}\n原 AI 显示分：${ai.score ?? '无'}，当时门槛：${ai.threshold ?? '无'}\n模型：${ai.model ?? '未记录'}\n当前公开分：${s.publicState?.score ?? '无'} · ${s.publicState?.selected ? '精选' : '未精选'}\n人工覆盖：${typeof s.override.fields.score === 'number' ? '分数 ' + s.override.fields.score : '未改分'}，${typeof s.override.fields.selected === 'boolean' ? (s.override.fields.selected ? '设为精选' : '取消精选') : '精选沿用 AI'}\n提示词版本：${ai.promptVersion ?? '未记录'}`;
  $('history').replaceChildren(...s.history.map(h => node('p', `${at(h.created_at)} · ${decisionNames[h.before_value.decision] ?? '未判断'} → ${decisionNames[h.after_value.decision] ?? '未判断'}${h.after_value.reason ? ' · ' + h.after_value.reason : ''}`, 'small')));
  if (s.history[0]?.operation === 'label') $('history').append(button('撤销这篇最近修改', () => undoLabel({ id: s.id, version: s.version })));
  renderBody(); renderProgress(); renderNavigation();
}
function renderBody() {
  const s = state.sample; if (!s) return;
  const text = state.body === 'summary' ? s.snapshot.summary : s.snapshot.material.bodyOriginal;
  $('article-body').textContent = text || (state.body === 'summary' ? '尚无可用中文摘要，请打开原文。' : '没有已抓取的正文，请打开原文。');
  $('body-length').textContent = `${state.body === 'summary' ? '摘要' : '正文'} · ${text?.length ?? 0} 字符`;
  $('show-full').setAttribute('aria-pressed', String(state.body === 'full')); $('show-summary').setAttribute('aria-pressed', String(state.body === 'summary'));
}
function renderProgress() {
  if (!state.queue) { $('progress-text').textContent = '单篇阅读'; $('progress').max = 1; $('progress').value = state.sample?.decision ? 1 : 0; return; }
  const q = state.queue, done = q.items.filter(i => i.decision).length, either = q.items.filter(i => i.decision === 'either').length, skipped = q.items.filter(i => i.skipped && !i.decision).length;
  $('progress-text').textContent = `${q.title}\n第 ${q.position + 1}/${q.items.length} 篇 · 已判 ${done} · 两可 ${either} · 待判 ${q.items.length - done}（其中跳过 ${skipped}）`;
  $('progress').max = q.items.length; $('progress').value = done;
}
function renderNavigation() {
  const q = state.queue, busy = state.busy;
  $('prev').disabled = busy || !q || q.position <= 0;
  $('next').disabled = busy || !q || q.position >= q.items.length - 1;
  $('skip').disabled = busy || !q;
  $('undo').disabled = busy || !state.lastUndo;
  for (const b of document.querySelectorAll('[data-decision]')) { b.disabled = busy || !state.sample; b.setAttribute('aria-pressed', String(b.dataset.decision === state.sample?.decision)); }
}
async function move(offset, skip = false) {
  const q = state.queue; if (!q) return;
  const position = Math.max(0, Math.min(q.items.length - 1, q.position + offset));
  await api(`queues/${q.id}/position`, { position, ...(skip ? { skipId: state.sample.id } : {}) });
  state.queue = await api('queues/' + q.id); await openSample(state.queue.items[position].sample_id);
  if (skip && position === q.items.length - 1) message('已保留为未判断。可以从我的标注或阅读队列继续复核。');
}
async function saveLabel(decision, clear = false, advance = true) {
  const current = state.sample; if (!current) return;
  saveDraft();
  const saved = await api('samples/' + current.id, { version: current.version, decision, reason: clear ? '' : $('reason').value.trim(), basis: $('basis').value });
  clearDraft(current.id); if (saved.version > current.version) state.lastUndo = { id: current.id, version: saved.version, queueId: state.queue?.id };
  state.sample = { ...current, ...saved };
  if (state.queue) state.queue = await api('queues/' + state.queue.id);
  message(clear ? '已清除判断，历史记录仍保留。' : '标注已保存，公开内容未改变。');
  await overview();
  if (advance && decision && $('auto-next').checked && state.queue && state.queue.position < state.queue.items.length - 1) await move(1);
  else { state.sample = await api('samples/' + current.id); renderSample(); }
}
async function loadLabels() {
  const q = new URLSearchParams({ page: String(state.page) });
  if ($('label-filter').value) q.set('decision', $('label-filter').value); if ($('label-query').value.trim()) q.set('q', $('label-query').value.trim());
  const data = await api('labels?' + q);
  const counts = Object.fromEntries(data.counts.map(c => [c.decision, c.n]));
  $('label-counts').replaceChildren(...Object.entries(decisionNames).map(([key, label]) => node('span', `${label} ${counts[key] ?? 0}`)));
  $('category-counts').textContent = data.categories.map(c => `${categoryName(c.category)} ${c.n}`).join(' · ');
  $('labels-list').replaceChildren(...data.rows.map(s => {
    const row = node('div', '', 'list-row');
    row.append(button(s.title, async () => { state.queue = null; await openSample(s.id); }, 'link'), node('p', `${decisionNames[s.decision]} · ${s.source} · ${basisNames[s.basis]} · ${at(s.updated_at)}${s.article_revision !== s.current_revision ? ' · 有新版本待复核' : ''}`, 'muted small'));
    if (s.reason) row.append(node('p', s.reason)); return row;
  }));
  if (!data.rows.length) $('labels-list').append(node('p', '还没有符合条件的标注。', 'muted'));
  $('labels-page').textContent = `第 ${data.page} 页`; $('labels-prev').disabled = data.page <= 1; $('labels-next').disabled = !data.hasMore;
}
async function loadBench() {
  await overview(); const data = await api('bench');
  $('runs').replaceChildren(...data.runs.map(r => { const row = node('div', '', 'list-row'); row.append(button(r.label, () => loadRun(r.id, true), 'link'), node('p', `${r.sample_size} 条 · ${at(r.created_at)} · ${r.split === 'stored' ? '历史评分对照，未重评' : r.split ?? '评测报告'}`, 'muted small')); return row; }));
  if (!data.runs.length) $('runs').append(node('p', '尚无对照报告。先冻结一批标注，再点击“对照当前 AI”。', 'muted'));
}
function table(headers, rows) {
  const wrap = node('div', '', 'table-wrap'), t = document.createElement('table'), head = document.createElement('thead'), tr = document.createElement('tr');
  for (const h of headers) tr.append(node('th', h)); head.append(tr); t.append(head); const body = document.createElement('tbody');
  for (const values of rows) { const r = document.createElement('tr'); for (const v of values) r.append(node('td', v)); body.append(r); }
  t.append(body); wrap.append(t); return wrap;
}
async function loadRun(id, reset = false) {
  const q = new URLSearchParams();
  if (!reset) { for (const [field, key] of [['bench-model', 'model'], ['bench-outcome', 'outcome'], ['bench-stratum', 'stratum']]) if ($(field).value) q.set(key, $(field).value); if ($('bench-disagree').checked) q.set('disagree', '1'); }
  const d = await api('bench/' + encodeURIComponent(id) + (q.size ? '?' + q : '')); state.run = d.run;
  $('bench-detail').hidden = false; $('run-title').textContent = d.run.label;
  if (reset) { $('bench-model').replaceChildren(...d.run.models.map(m => new Option(m, m))); $('bench-stratum').replaceChildren(new Option('全部类别', ''), ...d.strata.map(s => new Option(`${categoryName(s.stratum)} (${s.n})`, s.stratum ?? ''))); $('bench-outcome').value = ''; $('bench-disagree').checked = false; }
  $('run-summary').replaceChildren(table(['模型', '准确率', '查准率', '查全率', 'F1', '误选', '漏选', '未评出'], d.run.models.map(m => { const s = d.run.summary[m] ?? {}; return [m, pct(s.accuracy), pct(s.precision), pct(s.recall), pct(s.f1), s.fp ?? '—', s.fn ?? '—', s.errors ?? '—']; })));
  $('run-cases').replaceChildren(...d.rows.map(c => { const row = node('div', '', 'list-row'); row.append(node('strong', c.title), node('p', `人工：${decisionNames[c.gold] ?? c.gold} · ${categoryName(c.stratum)}`, 'muted small'));
    for (const [model, x] of Object.entries(c.by_model)) row.append(node('p', `${model}：${decisionNames[x.decision] ?? '未评出'} · ${x.score ?? '无分数'}${x.error ? ' · ' + x.error : ''}`, 'small'));
    const m = c.case_id.match(/^(.+)-r(\d+)$/); if (m) row.append(button('打开标注时的材料', async () => { const result = await api('open', { target: m[1], revision: Number(m[2]) }); state.queue = null; await openSample(result.sampleId); }, 'link'));
    const reason = Object.values(c.by_model).find(x => x.reason)?.reason; if (reason) row.append(node('p', reason, 'muted small')); return row;
  }));
  if (!d.rows.length) $('run-cases').append(node('p', '没有符合筛选条件的样本。', 'muted'));
  if (d.rows.length === 400) $('run-cases').append(node('p', '显示前 400 条，请按类别或结果缩小范围。', 'muted'));
  const sweep = d.run.summary[$('bench-model').value]?.sweep ?? [];
  $('run-sweep').replaceChildren(sweep.length ? table(['门槛', '查准率', '查全率', 'F1', '误选', '漏选'], sweep.map(s => [s.threshold ?? s.t, pct(s.precision ?? s.P), pct(s.recall ?? s.R), pct(s.f1 ?? s.F1), s.fp ?? '—', s.fn ?? '—'])) : node('p', '此报告未提供门槛扫描。', 'muted'));
}
function renderCorrection() {
  const s = state.sample;
  $('correction-submit').disabled = !s || s.currentRevision !== s.article_revision;
  $('correction-target').textContent = s ? `${s.snapshot.title}\n原 AI 分数 ${s.snapshot.ai.score ?? '无'} · 当前公开分数 ${s.publicState?.score ?? '无'} · ${s.publicState?.selected ? '当前精选' : '当前未精选'}${s.currentRevision !== s.article_revision ? '\n正文已有新版本，请先打开当前文章。' : ''}` : '请先打开一篇文章。';
  const f = s?.override.fields ?? {}; $('correction-score').value = typeof f.score === 'number' ? f.score : ''; $('correction-selected').value = typeof f.selected === 'boolean' ? String(f.selected) : 'auto'; $('correction-reason').value = '';
}
let correction = null;
$('correction-form').addEventListener('submit', event => {
  event.preventDefault(); if (!state.sample || state.busy) return;
  const scoreText = $('correction-score').value, selectedText = $('correction-selected').value;
  correction = { revision: state.sample.article_revision, version: state.sample.override.version, score: scoreText === '' ? null : Number(scoreText), selected: selectedText === 'auto' ? null : selectedText === 'true', reason: $('correction-reason').value.trim() };
  $('correction-preview').textContent = `${state.sample.snapshot.title}\n分数：${state.sample.publicState?.score ?? '无'} → ${correction.score ?? '恢复 AI 判断'}\n精选：${state.sample.publicState?.selected ? '是' : '否'} → ${correction.selected === null ? '恢复 AI 判断' : correction.selected ? '是' : '否'}\n原因：${correction.reason}`;
  $('correction-dialog').showModal();
});
$('correction-cancel').addEventListener('click', () => $('correction-dialog').close());
$('correction-confirm').addEventListener('click', () => perform(async () => {
  if (!correction || !state.sample) return;
  await api(`articles/${state.sample.article_id}/correction`, correction); $('correction-dialog').close();
  state.sample = await api('samples/' + state.sample.id); renderCorrection(); message('该篇人工修正已发布，原始 AI 评分与标注保留。');
}));
for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => perform(async () => { if (canNavigate()) await tab(b.dataset.tab); }));
for (const b of document.querySelectorAll('[data-decision]')) b.addEventListener('click', () => perform(() => saveLabel(b.dataset.decision)));
for (const b of document.querySelectorAll('[data-reason]')) b.addEventListener('click', () => { const reason = $('reason'); reason.value = [reason.value.trim(), b.dataset.reason].filter(Boolean).join('；').slice(0, 1000); saveDraft(); });
$('reason').addEventListener('input', saveDraft); $('basis').addEventListener('change', saveDraft);
$('show-full').addEventListener('click', () => { state.body = 'full'; $('basis').value = 'full'; saveDraft(); renderBody(); }); $('show-summary').addEventListener('click', () => { state.body = 'summary'; $('basis').value = 'summary'; saveDraft(); renderBody(); });
$('save-reason').addEventListener('click', () => perform(() => saveLabel(state.sample?.decision ?? null, false, false)));
$('clear-label').addEventListener('click', () => perform(() => saveLabel(null, true)));
$('reload-sample').addEventListener('click', () => perform(() => openSample(state.sample.id)));
async function undoLabel(u) {
  if (!u || !canNavigate()) return;
  await api(`samples/${u.id}/undo`, { version: u.version }); clearDraft(u.id); state.lastUndo = null;
  if (u.queueId && state.queue?.id !== u.queueId) state.queue = await api('queues/' + u.queueId);
  if (state.queue) { const index = state.queue.items.findIndex(i => i.sample_id === u.id); if (index >= 0) { await api(`queues/${state.queue.id}/position`, { position: index }); state.queue = await api('queues/' + state.queue.id); } else state.queue = null; }
  await openSample(u.id); await overview(); message('已撤销上一次，历史记录仍保留。');
}
$('undo').addEventListener('click', () => perform(() => undoLabel(state.lastUndo)));
for (const [id, offset, skip] of [['prev', -1, false], ['next', 1, false], ['skip', 1, true]]) $(id).addEventListener('click', () => perform(async () => { if (canNavigate()) await move(offset, skip); }));
$('open-form').addEventListener('submit', event => { event.preventDefault(); perform(async () => {
  if (!canNavigate()) return; const result = await api('open', { target: $('target').value.trim() }); state.queue = null; await openSample(result.sampleId);
}); });
$('queue-form').addEventListener('submit', event => { event.preventDefault(); perform(async () => {
  if (!canNavigate()) return; const id = commandId('queue'); await api('queues/' + id, { size: Number($('size').value), mode: $('mode').value, ...($('category').value ? { category: $('category').value } : {}) }); commands.delete('queue'); await overview(); await openQueue(id); message('已建立固定阅读队列，可随时中断并继续。');
}); });
$('labels-form').addEventListener('submit', event => { event.preventDefault(); state.page = 1; perform(loadLabels); });
$('labels-prev').addEventListener('click', () => perform(async () => { state.page = Math.max(1, state.page - 1); await loadLabels(); })); $('labels-next').addEventListener('click', () => perform(async () => { state.page++; await loadLabels(); }));
$('batch-form').addEventListener('submit', event => { event.preventDefault(); perform(async () => {
  const id = commandId('batch'); await api('batches/' + id, { title: $('batch-title').value.trim(), ...($('batch-queue').value ? { queueId: $('batch-queue').value } : {}) }); commands.delete('batch'); await overview(); message('校准批次已冻结。后续修改标注不会改变这份批次。');
}); });
$('bench-form').addEventListener('submit', event => { event.preventDefault(); if (state.run) perform(() => loadRun(state.run.id)); });
document.addEventListener('keydown', event => {
  if (state.tab !== 'read' || event.ctrlKey || event.metaKey || event.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
  const decision = { '1': 'select', '2': 'reject', '3': 'either' }[event.key];
  if (decision) { event.preventDefault(); perform(() => saveLabel(decision)); }
});
window.addEventListener('beforeunload', event => { if (hasDraft()) { saveDraft(); event.preventDefault(); event.returnValue = ''; } });
perform(async () => {
  await overview(); const q = new URLSearchParams(location.search), sample = q.get('sample'), queue = q.get('queue'), target = q.get('article'), initialTab = q.get('tab');
  if (queue) await openQueue(queue); else if (sample) await openSample(sample); else if (target) { const result = await api('open', { target }); await openSample(result.sampleId); }
  if (['labels', 'bench', 'correct'].includes(initialTab)) await tab(initialTab);
  if (!state.sample) message('可以直接打开文章，或建立一个小批次开始阅读。');
});
