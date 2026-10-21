#!/usr/bin/env python3
"""Read-only, model-free supervision. All published output is a whitelist of aggregate metrics."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
SQL = """
WITH expected AS (SELECT * FROM jsonb_each_text(:'expected_reports'::jsonb)),
g AS (SELECT value FROM settings WHERE key='llm_budget_grace'),
failed_models AS (SELECT model,count(*) AS failures,max(coalesce(finished_at,started_at)) AS latest_failure_at
 FROM receipt_attempts WHERE service='llm' AND origin='live' AND started_at>now()-interval '1 hour'
   AND status='failed' AND coalesce(error,'') NOT LIKE 'upstream admission deferred%' GROUP BY model),
usage AS (SELECT count(*) FILTER(WHERE a.id>coalesce((SELECT (value->>'baselineMaxId')::bigint FROM g),0)) AS day,
 count(*) FILTER(WHERE a.started_at>now()-interval '1 hour' AND (a.status<>'failed' OR a.error LIKE '自动放行：%'
   OR a.error LIKE '延迟自动放行：%' OR a.error LIKE '人工核对：供应商已计费%')) AS hour,
 count(*) FILTER(WHERE a.started_at>now()-interval '1 hour' AND (a.status<>'failed' OR a.error LIKE '自动放行：%'
   OR a.error LIKE '延迟自动放行：%' OR a.error LIKE '人工核对：供应商已计费%') AND left(r.purpose,7)<>'report_') AS content_hour,
 count(*) FILTER(WHERE a.started_at>now()-interval '1 hour' AND a.status='failed'
   AND coalesce(a.error,'') NOT LIKE 'upstream admission deferred%') AS failed_hour,
 (SELECT coalesce(sum(f.failures),0)::int FROM failed_models f WHERE NOT EXISTS (
   SELECT 1 FROM receipt_attempts healthy WHERE healthy.service='llm' AND healthy.origin='live'
     AND healthy.model IS NOT DISTINCT FROM f.model AND healthy.status='received' AND healthy.finished_at IS NOT NULL
     AND healthy.finished_at>=healthy.started_at AND healthy.started_at>f.latest_failure_at)) AS unresolved_failed_hour,
 (SELECT max(latest_failure_at) FROM failed_models) AS last_failure_at,
 max(a.finished_at) FILTER(WHERE a.status='received') AS last_success_at,
 count(*) FILTER(WHERE a.started_at>now()-interval '1 hour' AND a.status='unknown') AS unknown_hour,
 count(*) FILTER(WHERE a.status='pending') AS pending_calls,
 min(a.started_at) FILTER(WHERE (a.status<>'failed' OR a.error LIKE '自动放行：%'
   OR a.error LIKE '延迟自动放行：%' OR a.error LIKE '人工核对：供应商已计费%') AND a.started_at>now()-interval '1 hour') + interval '1 hour' AS hour_release_at,
 min(a.started_at) FILTER(WHERE (a.status<>'failed' OR a.error LIKE '自动放行：%'
   OR a.error LIKE '延迟自动放行：%' OR a.error LIKE '人工核对：供应商已计费%') AND a.started_at>now()-interval '1 hour' AND left(r.purpose,7)<>'report_') + interval '1 hour' AS content_release_at,
 min(a.started_at) FILTER(WHERE a.id>coalesce((SELECT (value->>'baselineMaxId')::bigint FROM g),0)) + interval '1 day' AS day_release_at,
 count(*) FILTER(WHERE a.status='pending' AND a.started_at<now()-interval '10 minutes') AS stale_calls
 FROM receipt_attempts a JOIN receipts r ON r.id=a.receipt_id
 WHERE a.service='llm' AND a.origin='live' AND a.started_at>now()-interval '1 day'),
queue AS (SELECT count(*) FILTER(WHERE processing_state='new') AS pending,
 count(*) FILTER(WHERE processing_state='failed') AS failed,
 count(*) FILTER(WHERE processing_state='paused') AS paused,
 count(*) FILTER(WHERE processing_state='new' AND processing_retry_at>now()) AS deferred,
 count(*) FILTER(WHERE processing_state='new' AND processing_error LIKE 'extract:%') AS extraction_waiting,
 min(processing_retry_at) FILTER(WHERE processing_state='new' AND processing_retry_at>now()) AS retry_at,
 count(*) FILTER(WHERE processing_state='new' AND (processing_retry_at IS NULL OR processing_retry_at<=now())
   AND coalesce(processing_error,'') NOT LIKE 'extract:%') AS analysis_ready,
 extract(epoch FROM now()-min(coalesce(processing_retry_at,created_at)) FILTER(WHERE processing_state='new'
   AND (processing_retry_at IS NULL OR processing_retry_at<=now()) AND coalesce(processing_error,'') NOT LIKE 'extract:%'))::int AS analysis_ready_age,
 count(*) FILTER(WHERE processing_state='new' AND (processing_retry_at IS NULL OR processing_retry_at<=now())
   AND processing_error LIKE 'extract:%') AS extraction_ready,
 extract(epoch FROM now()-min(coalesce(processing_retry_at,created_at)) FILTER(WHERE processing_state='new'
   AND (processing_retry_at IS NULL OR processing_retry_at<=now()) AND processing_error LIKE 'extract:%'))::int AS extraction_ready_age
 FROM articles WHERE processing_state IN ('new','failed','paused')),
public AS (SELECT * FROM publications WHERE eligible AND visibility='public' AND (NOT selected OR visible_after<=now()))
SELECT jsonb_build_object(
 'usage',(SELECT to_jsonb(u) FROM usage u),
 'daily_limit',coalesce((SELECT (value->'original'->>'per_day')::int FROM g),(SELECT per_day FROM budgets WHERE service='llm')),
 'heartbeat_age',(SELECT extract(epoch FROM now()-updated_at)::int FROM settings WHERE key='heartbeat.worker'),
 'scheduling_age',(SELECT extract(epoch FROM now()-max(finished_at))::int FROM job_runs WHERE job='sources.schedule' AND status='ok'),
 'analysis_age',(SELECT extract(epoch FROM now()-max(created_at))::int FROM analyses WHERE origin='model'),
 'extraction_age',(SELECT extract(epoch FROM now()-max(completed_on))::int FROM pgboss.job WHERE name='content.extract-body' AND state IN ('completed','failed')),
 'analysis_total',(SELECT count(*) FROM analyses WHERE origin='model'),
 'analyzed_hour',(SELECT count(*) FROM analyses WHERE origin='model' AND created_at>now()-interval '1 hour'),
 'last_analysis_at',(SELECT max(created_at) FROM analyses WHERE origin='model'),
 'last_collection_at',(SELECT max(created_at) FROM articles WHERE NOT backfill),
 'raw_total',(SELECT count(*) FROM articles),
 'raw_hour',(SELECT count(*) FROM articles WHERE NOT backfill AND created_at>now()-interval '1 hour'),
 'waiting',(SELECT count(*) FROM articles WHERE processing_state IN ('new','failed')),
 'queue',(SELECT to_jsonb(q) FROM queue q),
 'processing_items',(SELECT coalesce(jsonb_agg(to_jsonb(p)),'[]'::jsonb) FROM
   (SELECT a.id,a.revision,a.title,s.name AS source,a.processing_state AS state,a.processing_stage AS stage,
     a.processing_handoffs AS handoffs,a.processing_no_progress_handoffs AS stalled_handoffs,
     a.processing_failure_count AS failures,a.processing_progress_at AS progress_at,
     a.processing_retry_at AS retry_at,a.processing_paused_at AS paused_at,a.processing_pause_reason AS reason,
     CASE WHEN a.processing_state='paused' THEN '核查来源或故障后恢复；已完成的请求结果会复用'
       WHEN a.processing_state='failed' THEN '未知请求优先按冷却时间和成功回执自动恢复；超出条件再核查'
       WHEN a.processing_retry_at>now() THEN '等待重试时间；正常新稿优先处理'
       ELSE '等待当前阶段完成' END AS next_action
   FROM articles a JOIN sources s ON s.id=a.source_id WHERE a.processing_state IN ('new','failed','paused')
   ORDER BY (a.processing_state='paused') DESC,a.processing_paused_at DESC NULLS LAST,a.discovered_at DESC LIMIT 10) p),
 'public_total',(SELECT count(*) FROM public),
 'last_public_change_at',(SELECT max(updated_at) FROM public),
 'latest_timeline_at',(SELECT max(timeline_at) FROM public),
 'public_changed_hour',(SELECT count(*) FROM public WHERE updated_at>now()-interval '1 hour'),
 'sources',(SELECT count(*) FROM sources WHERE enabled),
 'failing_sources',(SELECT count(*) FROM sources WHERE enabled AND fail_count>=3),
 'report_presence',(SELECT coalesce(jsonb_object_agg(e.key,
   EXISTS(SELECT 1 FROM reports r WHERE r.kind=e.key AND r.key=e.value)),'{}'::jsonb) FROM expected e),
 'reports',(SELECT jsonb_agg(to_jsonb(r)) FROM (SELECT DISTINCT ON(kind) kind,key,generated_at,
 CASE WHEN kind='daily' THEN coalesce((content->'metrics'->>'totalEvents')::int,0)
 ELSE coalesce((content->'metrics'->>'totalStories')::int,0) END AS items
 FROM reports ORDER BY kind,key DESC) r));
"""

def run(command, **kwargs):
    return subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          universal_newlines=True, encoding='utf-8', timeout=kwargs.pop('timeout', 20), **kwargs)

def send_email(config, subject, text):
    try:
        result = run(['docker', 'exec', '-i', 'uptime-kuma', 'node', '-e',
                      (ROOT / 'scripts/watchdog-mail.cjs').read_text(encoding='utf-8')],
                     input=json.dumps({'to': config['recipient'], 'subject': subject, 'text': text}), timeout=30)
        return result.returncode == 0 and json.loads(result.stdout).get('ok') is True
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError): return False

def problems(s):
    found = []
    for name, healthy in s['services'].items():
        if not healthy: found.append(name + ' 服务不可用')
    if not s['http_ok']: found.append('网站或 API 健康检查失败')
    if s.get('log_protected') is False: found.append('私有日志访问保护异常')
    if not s['db_ok']: return found + ['数据库运行统计读取失败']
    if s.get('heartbeat_age') is None or s['heartbeat_age'] > 180: found.append('worker 心跳超过三分钟未更新')
    if s.get('scheduling_age') is None or s['scheduling_age'] > 900: found.append('来源调度超过十五分钟未成功')
    u = s['usage']
    if s['daily_limit'] != 1000: found.append('日常调用基准偏离已确认的1000次')
    if u['stale_calls']: found.append('模型请求超过十分钟仍未返回')
    unresolved = u.get('unresolved_failed_hour')
    if not isinstance(unresolved, int) or unresolved < 0: unresolved = u.get('failed_hour', 0)
    if unresolved >= 3 or u.get('unknown_hour', 0): found.append('本小时模型调用累计失败达到三次或存在未知结果')
    if s.get('queue', {}).get('failed', 0): found.append('有失败材料尚未恢复，请检查处理队列')
    if s.get('queue', {}).get('paused', 0): found.append('有文章触发循环保护，已暂缓处理；其他新稿继续运行')
    if s['waiting'] and u['day'] >= s['daily_limit']: found.append('日常滚动额度耗尽，材料仍在等待')
    elif not u.get('pending_calls', 0):
        q = s.get('queue', {})
        # Only overdue, runnable analysis counts. A future retry, extraction-only work,
        # or an article just arriving after a quiet period is not a stalled model pipeline.
        if (q.get('analysis_ready', 0) and (q.get('analysis_ready_age') or 0) > 5700
                and u['content_hour'] < s.get('content_hour_limit', 38)
                and (s.get('analysis_age') is None or s['analysis_age'] > 5700)):
            found.append('有待处理材料且仍有调用空间，但分析超过九十五分钟未推进')
        if (q.get('extraction_ready', 0) and (q.get('extraction_ready_age') or 0) > 5700
                and (s.get('extraction_age') is None or s['extraction_age'] > 5700)):
            found.append('正文提取任务超过九十五分钟未推进')
    if s['failing_sources']: found.append('有启用来源连续采集失败三次以上')
    for kind, key in s['expected_reports'].items():
        # Exact edition existence is independent of the latest card or an older issue's revision.
        present = s['report_presence'].get(kind, False) if 'report_presence' in s else any(
            r['kind'] == kind and r['key'] == key for r in s.get('reports') or [])
        if not present:
            found.append({'daily': '日报', 'weekly': '周报', 'monthly': '月报'}[kind] + '未按期生成')
    return found

def admission_status(now):
    """Read only the bridge's safe, current admission deadline; never infer it from elapsed time."""
    try:
        data = json.loads((ROOT / '.data/codex-admission.json').read_text(encoding='utf-8'))
        if not isinstance(data.get('model'), str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}', data['model']): return None
        stamps = {}
        for key in ['retryAt', 'observedAt']:
            value = data[key]
            if not isinstance(value, str): return None
            form = '%Y-%m-%dT%H:%M:%S.%fZ' if '.' in value else '%Y-%m-%dT%H:%M:%SZ'
            stamps[key] = dt.datetime.strptime(value, form).replace(tzinfo=dt.timezone.utc)
        if not (stamps['observedAt'] <= now + dt.timedelta(seconds=60) and stamps['observedAt'] < stamps['retryAt'] and now < stamps['retryAt']): return None
        return {key: data[key] for key in ['model', 'retryAt', 'observedAt']}
    except (OSError, ValueError, KeyError, TypeError, AttributeError): return None

def processing_status(s):
    """Explain aggregate queue state without exposing provider errors or article contents."""
    result = {'code': 'unavailable', 'label': '运行异常', 'detail': '服务或数据库检查未通过，请查看异常提示。', 'resume_at': None}
    if not s.get('db_ok') or not s.get('http_ok') or not all(s.get('services', {}).values()): return result
    if s.get('heartbeat_age') is None or s['heartbeat_age'] > 180:
        result['detail'] = '处理进程心跳延迟，请查看异常提示。'; return result
    u, q = s.get('usage', {}), s.get('queue', {})
    pending = q.get('pending', s.get('waiting', 0))
    if u.get('stale_calls') or u.get('unknown_hour'):
        result['detail'] = '模型请求超时或结果待确认，请查看异常提示。'; return result
    if s.get('admission') and (pending or u.get('pending_calls')) and not problems(s):
        return {'code': 'waiting_admission', 'label': '等待模型准入',
                'detail': '已观察到上游准入等待；新请求按建议期限等待，已有请求继续执行，采集与其他任务继续运行。',
                'resume_at': s['admission']['retryAt']}
    if u.get('pending_calls', 0):
        return {'code': 'processing', 'label': '正在处理', 'detail': '{} 个模型请求在途，采集与摘要任务继续运行。'.format(u['pending_calls']), 'resume_at': None}
    if not pending and q.get('paused', 0) and not q.get('failed', 0):
        return {'code': 'paused', 'label': '有文章暂缓处理', 'detail': '异常文章已退出主队列，采集和其他新稿继续运行；请查看单篇处理保护。', 'resume_at': None}
    if not pending:
        return {'code': 'failed' if q.get('failed') else 'idle', 'label': '失败材料待恢复' if q.get('failed') else '等待新材料',
                'detail': '{} 篇材料处理失败，系统按回执规则尝试自动恢复；超出条件时需排查。'.format(q['failed']) if q.get('failed') else '当前没有待分析材料，持续按计划检查信源。', 'resume_at': None}
    if u.get('day', 0) >= s.get('daily_limit', 1000):
        return {'code': 'daily_limit', 'label': '等待日额度', 'detail': '滚动 24 小时调用额度已满，旧请求移出窗口后逐步恢复。', 'resume_at': u.get('day_release_at')}
    if u.get('hour', 0) >= s.get('hour_limit', 40) or u.get('content_hour', 0) >= s.get('content_hour_limit', 38):
        total_full = u.get('hour', 0) >= s.get('hour_limit', 40)
        return {'code': 'hourly_limit', 'label': '等待小时额度', 'detail': '总调用已达滚动小时配额，额度释放后由队列继续处理。' if total_full else '内容处理已达滚动小时配额；报刊保留调用空间，额度释放后由队列继续处理。',
                'resume_at': u.get('hour_release_at') if total_full else u.get('content_release_at')}
    if q.get('deferred', 0) >= pending:
        return {'code': 'retry', 'label': '等待队列重试', 'detail': '待处理材料均处于重试等待期；采集继续运行。', 'resume_at': q.get('retry_at')}
    return {'code': 'queued', 'label': '等待队列调度', 'detail': '仍有处理额度，材料等待任务领取；部分处理中间步骤不产生模型请求。', 'resume_at': None}

def service_health(s):
    """Presentation only: a business exception does not establish that the service is down."""
    healthy = (s.get('db_ok') is True and s.get('http_ok') is True
               and bool(s.get('services')) and all(s['services'].values())
               and s.get('heartbeat_age') is not None and s['heartbeat_age'] <= 180)
    return {'code': 'healthy' if healthy else 'unavailable',
            'label': '服务检查正常' if healthy else '服务检查未通过'}

def normalized_issue(issue):
    return '本小时模型调用累计失败达到三次或存在未知结果' if issue == '本小时模型调用连续失败或存在未知结果' else issue

def snapshot(now):
    s = {'at': now.isoformat(), 'services': {}, 'http_ok': True, 'db_ok': False}
    for name in ['api', 'worker', 'web', 'db']:
        r = run(['docker', 'inspect', '--format', '{{.State.Running}}', 'filmtechnews-' + name + '-1'])
        s['services'][name] = r.returncode == 0 and r.stdout.strip() == 'true'
    r = run(['systemctl', 'is-active', 'filmtech-codex.service'])
    s['services']['codex'] = r.stdout.strip() == 'active'
    r = run(['docker', 'exec', 'filmtechnews-worker-1', 'printenv', 'LLM_HOURLY_CALL_LIMIT', 'LLM_REPORT_HOURLY_RESERVE'])
    limits = r.stdout.splitlines()
    if r.returncode == 0 and len(limits) == 2 and all(v.isdigit() for v in limits):
        s['hour_limit'] = int(limits[0])
        s['content_hour_limit'] = max(0, int(limits[0]) - int(limits[1]))
    for url in ['http://127.0.0.1:3310/api/health', 'https://filmtech.lumenghe.com/api/health']:
        try:
            with urllib.request.urlopen(url, timeout=5) as response:
                s['http_ok'] = s['http_ok'] and response.status == 200
        except Exception: s['http_ok'] = False
    try:
        with urllib.request.urlopen('https://filmtech.lumenghe.com/log/status.json', timeout=5): s['log_protected'] = False
    except urllib.error.HTTPError as error: s['log_protected'] = error.code == 401
    except Exception: s['log_protected'] = False
    expected = {}
    daily_hour = 8 if now.date().isoformat() >= '2026-10-15' else 9
    if now.hour >= daily_hour + 1: expected['daily'] = now.date().isoformat()
    period_hour = 8 if now.date().isoformat() >= '2026-10-15' else 10
    if now.weekday() == 0 and now.hour >= period_hour + 1:
        y, w, _ = (now.date() - dt.timedelta(days=7)).isocalendar()
        expected['weekly'] = '{}-W{:02d}'.format(y, w)
    month_deadline = (9, 0) if now.date().isoformat() >= '2026-10-15' else (11, 30)
    if now.day == 1 and (now.hour, now.minute) >= month_deadline:
        expected['monthly'] = (now.date().replace(day=1) - dt.timedelta(days=1)).strftime('%Y-%m')
    s['expected_reports'] = expected
    # psql quotes the JSON variable as a SQL literal; stdin enables its variable substitution.
    r = run(['docker', 'exec', '-i', 'filmtechnews-db-1', 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
             '-v', 'expected_reports=' + json.dumps(expected), '-U', 'aihot', '-d', 'aihot'], input=SQL)
    if r.returncode == 0:
        try: s.update(json.loads(r.stdout)); s['db_ok'] = True
        except ValueError: pass
    s['admission'] = admission_status(now)
    s['problems'] = problems(s)
    s['status'] = 'attention' if s['problems'] else 'ok'
    s['processing'] = processing_status(s)
    s['service_health'] = service_health(s)
    return s

def atomic(path, value, mode):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=True), encoding='utf-8')
    os.chmod(str(temporary), mode)
    os.replace(str(temporary), str(path))

def alert_body(sample, issues, log_url):
    lines = [sample['at'], '具体异常：'] + issues
    lines.extend(['', '现场状态：', '服务：' + '；'.join(name + (' 正常' if ok else ' 不可用') for name, ok in sample.get('services', {}).items())])
    queue, usage = sample.get('queue', {}), sample.get('usage', {})
    lines.extend(['队列：待处理 {}，失败 {}，暂缓 {}'.format(queue.get('pending', 0), queue.get('failed', 0), queue.get('paused', 0)),
                  '本小时模型：失败 {}，结果未知 {}，超过十分钟未返回 {}'.format(usage.get('failed_hour', 0), usage.get('unknown_hour', 0), usage.get('stale_calls', 0)),
                  '启用信源连续失败：{} 个'.format(sample.get('failing_sources', 0)),
                  '应出刊期：' + json.dumps(sample.get('expected_reports', {}), ensure_ascii=False),
                  '刊期存在性：' + json.dumps(sample.get('report_presence', {}), ensure_ascii=False)])
    for item in sample.get('processing_items', []):
        if item.get('state') == 'paused':
            lines.extend(['暂缓文章：' + item['title'], '原因：' + (item.get('reason') or '循环保护'),
                          '下一步：' + item['next_action'],
                          '文章：https://filmtech.lumenghe.com/items/' + item['id']])
    return '\n'.join(lines + ['查看：' + log_url])

def repair_summary(config, now):
    """Only a live controller may take over mail; stale/broken automation falls back to this monitor."""
    if not config.get('repair_enabled'): return None, False
    try:
        data = json.loads((Path(config['directory']) / 'repair-public.json').read_text(encoding='utf-8'))
        stamp = data['checkedAt']
        if not isinstance(stamp, str) or not stamp.endswith('Z'): return None, False
        checked = dt.datetime.strptime(stamp[:19], '%Y-%m-%dT%H:%M:%S').replace(tzinfo=dt.timezone.utc)
        active = data.get('enabled') is True and -60 <= (now - checked).total_seconds() <= 900
        fields = ['enabled','model','effort','checkedAt','stage','detail','incidentId','startedAt','finishedAt','result','calls','rounds','mailPending','mailFailed','mailOk']
        summary = {k: data[k] for k in fields if k in data}
        for name, keys in {
            'recovery': ['pending','eligible','cooling','manual','nextEligibleAt'],
            'degradation': ['state','since','elapsedMinutes','recentUnknown','recentReleased'],
            'diagnosis': ['state','reason'],
            'fixedRecovery': ['state','checkedAt','nextCheckAt'],
        }.items():
            if isinstance(data.get(name), dict): summary[name] = {k: data[name][k] for k in keys if k in data[name]}
        if isinstance(data.get('issues'), list): summary['issues'] = [p for p in data['issues'] if isinstance(p, str)]
        if isinstance(data.get('events'), list):
            keys = ['id','startedAt','finishedAt','clearedAt','stage','issues','automatic']
            summary['events'] = [{k: event[k] for k in keys if k in event}
                                 for event in data['events'][-40:] if isinstance(event, dict)]
        summary['available'] = active
        return summary, active
    except (OSError, ValueError, KeyError, TypeError): return None, False

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['sample', 'hourly', 'summary', 'test-email'], default='sample')
    args = parser.parse_args()
    config = json.loads(Path('/etc/filmtech-watchdog.json').read_text(encoding='utf-8'))
    directory = Path(config['directory']); directory.mkdir(parents=True, exist_ok=True)
    with (directory / 'lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.mode == 'test-email':
            ok = send_email(config, '[FilmTechNews] 监工邮件通道测试', '这是部署验收测试，并非生产故障。云端监工已配置每小时检查、每三小时汇总，异常可通过本邮件通道报告。运行日志：' + config['log_url'])
            print(json.dumps({'mail_test_ok': ok})); return 0 if ok else 1
        state_file = directory / 'state.json'
        state = json.loads(state_file.read_text(encoding='utf-8')) if state_file.exists() else {'alerts': {}, 'history': []}
        now = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))); stamp = time.time()
        try: s = snapshot(now)
        except (OSError, subprocess.TimeoutExpired):
            s = {'at': now.isoformat(), 'status': 'attention', 'services': {}, 'http_ok': False,
                 'db_ok': False, 'problems': ['监工采样超时或运行工具不可用']}
            s['processing'] = processing_status(s)
            s['service_health'] = service_health(s)
        due = []
        repair, delegated = repair_summary(config, now)
        if (delegated and repair.get('incidentId') and repair.get('stage') not in ['idle', 'recovered']
                and set(map(normalized_issue, s['problems'])).intersection(map(normalized_issue, repair.get('issues', [])))):
            s['incident_id'] = repair['incidentId']
        for issue in s['problems']:
            alert = state['alerts'].setdefault(issue, {'seen': 0, 'last_seen': 0, 'sent': 0})
            if stamp - alert['last_seen'] >= 120: alert['seen'] += 1; alert['last_seen'] = stamp
            if alert['seen'] >= 2 and stamp - alert['sent'] >= 21600:
                due.append(issue)
        if due and not delegated:
            body = alert_body(s, due, config['log_url'])
            if config.get('repair_enabled'): body += '\n自动修复通道不可用或超过十五分钟未刷新，本邮件由独立监工兜底发送。'
            ok = send_email(config, '[FilmTechNews] 运行异常', body)
            state['mail_ok'] = ok; state['mail_at'] = s['at']
            if ok:
                for issue in due: state['alerts'][issue]['sent'] = stamp
        recovered = []
        for issue in list(state['alerts']):
            if issue not in s['problems']:
                alert = state['alerts'].pop(issue)
                if alert['sent']: recovered.append(issue)
        if recovered and not delegated:
            state['mail_ok'] = send_email(config, '[FilmTechNews] 运行恢复', '\n'.join(recovered) + '\n以上异常已恢复。查看：' + config['log_url'])
            state['mail_at'] = s['at']
        if args.mode != 'sample':
            previous = next((h for h in reversed(state['history']) if h['mode'] == args.mode), None)
            delta = {}
            for name in ['raw_total', 'analysis_total', 'public_total']:
                if previous and name in s and name in previous: delta[name] = s[name] - previous[name]
            state['history'].append(dict(s, mode=args.mode, delta=delta))
            state['history'] = state['history'][-240:]
        state['latest'] = s
        atomic(state_file, state, 0o600)
        public = Path(config['public_directory']); public.mkdir(parents=True, exist_ok=True)
        atomic(public / 'status.json', {'latest': s, 'history': state['history'], 'repair': repair,
               'mail': {'configured': True, 'last_ok': repair.get('mailOk') if delegated and repair.get('mailOk') is not None else state.get('mail_ok'), 'at': state.get('mail_at')}}, 0o644)
        print(json.dumps({'at': s['at'], 'mode': args.mode, 'status': s['status'], 'problem_count': len(s['problems'])}))
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
