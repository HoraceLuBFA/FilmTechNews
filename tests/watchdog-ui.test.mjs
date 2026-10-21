import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../deploy/watchdog/index.html', import.meta.url), 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');

function ui() {
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.events = {}; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(name, value) { this.attributes[name] = value; }
    addEventListener(name, handler) { this.events[name] = handler; }
  }
  const elements = new Map();
  const document = {
    createElement: tag => new Element(tag),
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element('div')); return elements.get(id); },
  };
  const api = runInNewContext(`${script}\n({serviceState,recoveryPresentation,historyAssociations,renderHistory,
    setHistory:(history,events)=>{historyData=history;repairEvents=events;}})`, {
    document, fetch: () => new Promise(() => {}), setInterval() {},
  });
  return { ...api, elements };
}
const sample = () => ({ status: 'attention', db_ok: true, http_ok: true, heartbeat_age: 60,
  services: { api: true, worker: true }, usage: { unknown_hour: 1, failed_hour: 2 },
  queue: { failed: 1, paused: 0 }, problems: ['本小时模型调用累计失败达到三次或存在未知结果'],
  processing: { code: 'unavailable', label: '运行异常', detail: '模型请求结果待确认' } });
const allText = node => [node.textContent || '', ...node.children.map(allText)].join(' ');

test('service availability and bounded recovery waiting do not clear original business problems', () => {
  const view = ui(), s = sample(), original = JSON.stringify(s);
  const repair = { available: true, stage: 'waiting_recovery', recovery: { pending: 1, eligible: 0, cooling: 1, manual: 0 },
    diagnosis: { state: 'stopped' }, fixedRecovery: { state: 'waiting', nextCheckAt: '2026-10-20T14:40:00Z' } };
  assert.equal(view.serviceState(s).healthy, true);
  const presentation = view.recoveryPresentation(s, repair, false);
  assert.equal(presentation.label, '等待自动恢复');
  assert.equal(presentation.warn, true);
  assert.equal(presentation.resumeAt, repair.fixedRecovery.nextCheckAt);
  assert.equal(JSON.stringify(s), original);
  s.http_ok = false;
  assert.equal(view.recoveryPresentation(s, repair, false).label, '服务检查未通过');
  s.http_ok = true; repair.recovery.manual = 1;
  assert.equal(view.recoveryPresentation(s, repair, false).label, '需要人工核查');
  assert.equal(view.recoveryPresentation(s, repair, true).label, '采样已过期，请检查监工');
});

test('a stopped diagnosis can coexist with fixed recovery and stale automation cannot claim active recovery', () => {
  const view = ui(), s = sample(), repair = { available: true, stage: 'waiting_recovery', recovery: { pending: 1, eligible: 1, cooling: 0, manual: 0 },
    diagnosis: { state: 'stopped', reason: '模型诊断未取得结果' }, fixedRecovery: { state: 'waiting' } };
  assert.equal(view.recoveryPresentation(s, repair, false).label, '等待自动恢复');
  repair.stage = 'escalated';
  assert.equal(view.recoveryPresentation(s, repair, false).label, '需要人工核查');
  repair.stage = 'waiting_recovery';
  repair.fixedRecovery.state = 'unavailable';
  assert.equal(view.recoveryPresentation(s, repair, false).label, '自动恢复通道不可用');
  repair.fixedRecovery.state = 'waiting';
  repair.available = false;
  assert.notEqual(view.recoveryPresentation(s, repair, false).label, '等待自动恢复');
  s.problems = []; s.status = 'ok'; s.queue.failed = 0;
  const normal = view.recoveryPresentation(s, { available: true, stage: 'idle' }, false);
  assert.equal(normal.label, s.processing.label);
});

test('completed repair counters cannot revive waiting or hide actual current problems', () => {
  const view=ui(),s=sample(),repair={available:true,stage:'recovered',recovery:{pending:1,eligible:1,cooling:1,manual:1},
    fixedRecovery:{state:'unavailable'},degradation:{state:'persistent_model_failures'}};
  assert.equal(view.recoveryPresentation(s,repair,false).label,'业务处理存在异常');
  s.problems=[];s.status='ok';s.queue.failed=0;s.processing={code:'idle',label:'等待新材料',detail:'当前没有待分析材料'};
  const normal=view.recoveryPresentation(s,repair,false);
  assert.equal(normal.label,'等待新材料');assert.equal(normal.warn,false);
  s.http_ok=false;assert.equal(view.recoveryPresentation(s,repair,false).label,'服务检查未通过');
  s.http_ok=true;s.queue.paused=1;assert.equal(view.recoveryPresentation(s,repair,false).label,'需要人工核查');
  assert.equal(view.recoveryPresentation(s,repair,true).label,'采样已过期，请检查监工');
});

test('admission waiting is a normal processing explanation while actual anomalies keep priority', () => {
  const view=ui(),s=sample(),repair={available:true,stage:'idle'};
  s.problems=[];s.status='ok';s.queue.failed=0;
  s.processing={code:'waiting_admission',label:'等待模型准入',detail:'已有请求继续执行',resume_at:'2026-10-21T12:05:00.000Z'};
  const waiting=view.recoveryPresentation(s,repair,false);
  assert.equal(waiting.label,'等待模型准入');assert.equal(waiting.warn,false);assert.equal(waiting.resumeAt,s.processing.resume_at);
  s.problems=['有失败材料尚未恢复，请检查处理队列'];s.status='attention';s.queue.failed=1;
  assert.equal(view.recoveryPresentation(s,repair,false).label,'业务处理存在异常');
  s.http_ok=false;assert.equal(view.recoveryPresentation(s,repair,false).label,'服务检查未通过');
  s.http_ok=true;s.queue.paused=1;assert.equal(view.recoveryPresentation(s,repair,false).label,'需要人工核查');
  s.problems=[];s.status='ok';s.queue.failed=0;s.queue.paused=0;s.processing={code:'idle',label:'等待新材料'};
  assert.equal(view.recoveryPresentation(s,repair,false).label,'等待新材料');
});

test('persistent model failures explain continued fixed recovery while retaining the original cooldown detail', () => {
  const view=ui(),s=sample(),repair={available:true,stage:'waiting_recovery',
    recovery:{pending:2,eligible:0,cooling:2,manual:0,nextEligibleAt:'2026-10-21T08:30:00Z'},
    fixedRecovery:{state:'waiting',nextCheckAt:'2026-10-21T08:40:00Z'},
    degradation:{state:'persistent_model_failures',since:'2026-10-21T05:00:00Z',elapsedMinutes:180,recentUnknown:1,recentReleased:2}};
  const original=JSON.stringify(s),presentation=view.recoveryPresentation(s,repair,false);
  assert.equal(presentation.label,'模型请求持续异常');assert.equal(presentation.warn,true);
  assert.match(presentation.detail,/已等待 180 分钟/);assert.match(presentation.detail,/最近一小时/);
  assert.match(presentation.detail,/未知 1 个、已按规则释放 2 个/);
  assert.match(presentation.detail,/固定恢复规则仍在执行/);assert.match(presentation.detail,/具体原因尚未确定/);
  assert.match(presentation.detail,/待确认请求 2 个，可恢复 0 个，冷却等待 2 个/);
  assert.equal(presentation.resumeAt,repair.fixedRecovery.nextCheckAt);
  assert.equal(JSON.stringify(s),original);
  repair.degradation=null;
  assert.equal(view.recoveryPresentation(s,repair,false).label,'等待自动恢复');
  repair.stage='recovered';repair.recovery={pending:0,eligible:0,cooling:0,manual:0};
  assert.notEqual(view.recoveryPresentation(s,repair,false).label,'模型请求持续异常');
});

test('service failures, manual intervention, unavailable recovery and stale sampling precede degradation display', () => {
  const view=ui(),s=sample(),repair={available:true,stage:'waiting_recovery',recovery:{pending:1,eligible:0,cooling:1,manual:0},
    fixedRecovery:{state:'waiting'},degradation:{state:'persistent_model_failures',elapsedMinutes:135,recentUnknown:1,recentReleased:0}};
  s.http_ok=false;assert.equal(view.recoveryPresentation(s,repair,false).label,'服务检查未通过');
  s.http_ok=true;repair.recovery.manual=1;assert.equal(view.recoveryPresentation(s,repair,false).label,'需要人工核查');
  repair.recovery.manual=0;s.queue.paused=1;assert.equal(view.recoveryPresentation(s,repair,false).label,'需要人工核查');
  s.queue.paused=0;repair.fixedRecovery.state='unavailable';assert.equal(view.recoveryPresentation(s,repair,false).label,'自动恢复通道不可用');
  repair.fixedRecovery.state='waiting';repair.available=false;
  assert.notEqual(view.recoveryPresentation(s,repair,false).label,'模型请求持续异常');
  assert.equal(view.recoveryPresentation(s,repair,true).label,'采样已过期，请检查监工');
});

test('history uses stored event ids when available and marks time-and-reason matches as inferred', () => {
  const view = ui(), h = { ...sample(), at: '2026-10-20T14:05:00Z', mode: 'hourly' };
  const events = [{ id: 'matching', startedAt: '2026-10-20T14:00:00Z', finishedAt: '2026-10-20T14:30:00Z',
    stage: 'recovered', issues: ['本小时模型调用连续失败或存在未知结果'] },
  { id: 'later', startedAt: '2026-10-20T15:00:00Z', stage: 'escalated', issues: h.problems },
  { id: 'unrelated', startedAt: '2026-10-20T14:00:00Z', stage: 'escalated', issues: ['来源采集失败'] }];
  const inferred = view.historyAssociations(h, events);
  assert.equal(inferred.inferred, true);
  assert.deepEqual(Array.from(inferred.events, event => event.id), ['matching']);
  assert.equal(view.historyAssociations({ ...h, at: '2026-10-20T14:31:00Z' }, [events[0]]).events.length, 0);
  assert.equal(view.historyAssociations({ ...h, incident_id: 'later' }, events).inferred, false);
  assert.deepEqual(Array.from(view.historyAssociations({ ...h, incident_id: 'later' }, events).events, event => event.id), ['later']);
  assert.equal(view.historyAssociations({ ...h, incident_id: 'expired' }, events).events.length, 0);
});

test('history details are operable by click, retain the original state, and explain later recovery without rewriting it', () => {
  const view = ui(), h = { ...sample(), at: '2026-10-20T14:05:00Z', mode: 'summary', waiting: 4,
    delta: { raw_total: 3, analysis_total: 2, public_total: 1 } }, original = JSON.stringify(h);
  view.setHistory([h], [{ id: 'event-1', startedAt: '2026-10-20T14:00:00Z', finishedAt: '2026-10-20T14:30:00Z',
    stage: 'recovered', issues: h.problems }]);
  view.renderHistory();
  const history = view.elements.get('history'), [row, detail] = history.children, button = row.children[5].children[0];
  assert.equal(button.tagName, 'button');
  assert.equal(button.attributes['aria-controls'], detail.id);
  assert.equal(button.attributes['aria-expanded'], 'false');
  assert.equal(detail.hidden, true);
  button.events.click();
  assert.equal(detail.hidden, false);
  assert.equal(button.attributes['aria-expanded'], 'true');
  assert.match(allText(detail), /按检查时间与异常原因推断/);
  assert.match(allText(detail), /后来恢复/);
  assert.match(allText(detail), /本小时未知 1，失败 2；材料：失败 1/);
  assert.equal(button.textContent, '异常 · 详情');
  view.renderHistory();
  assert.equal(view.elements.get('history').children[1].hidden, false, 'refresh retains the expanded detail');
  assert.equal(JSON.stringify(h), original);
});

test('legacy history with no matching incident states the evidence limit and renders external strings as text', () => {
  const view = ui(), h = { ...sample(), at: '2026-10-20T14:05:00Z', mode: 'hourly', problems: ['<script>原始异常</script>'] };
  view.setHistory([h], []); view.renderHistory();
  const detail = view.elements.get('history').children[1];
  assert.match(allText(detail), /未保存事件关联/);
  assert.match(allText(detail), /无法核实后来恢复时间/);
  assert.match(allText(detail), /<script>原始异常<\/script>/);
  assert.ok(!('innerHTML' in detail));
});
