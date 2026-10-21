"""Monitoring rules use fixed snapshots; no network, database or mail is contacted."""
import importlib.util
import datetime as dt
import io
import json
from pathlib import Path
import unittest
from unittest.mock import MagicMock, patch
import subprocess
import sys
import tempfile
import urllib.error

spec = importlib.util.spec_from_file_location('watchdog', Path(__file__).resolve().parents[1] / 'scripts/filmtech-watchdog.py')
watchdog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watchdog)

class WatchdogTests(unittest.TestCase):
    def setUp(self):
        self.sample = {'services': {'api': True, 'worker': True}, 'http_ok': True, 'db_ok': True,
                       'daily_limit': 1000, 'usage': {'day': 350, 'hour': 39, 'content_hour': 38, 'stale_calls': 0},
                       'heartbeat_age': 60, 'scheduling_age': 30, 'analysis_age': 6000,
                       'waiting': 100, 'queue': {'pending': 100, 'analysis_ready': 100, 'analysis_ready_age': 6000},
                       'failing_sources': 0, 'expected_reports': {}, 'reports': []}

    def test_hourly_wait_is_not_a_failure(self):
        self.assertEqual(watchdog.problems(self.sample), [])

    def test_subprocess_stdin_and_output_preserve_chinese_text(self):
        result = watchdog.run([sys.executable, '-c', 'import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())'], input='日报与月报')
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '日报与月报')

    def test_repair_mail_delegation_requires_a_fresh_heartbeat_and_whitelists_output(self):
        now = dt.datetime(2026, 10, 18, 4, 0, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as directory:
            config = {'repair_enabled': True, 'directory': directory}
            data = {'enabled': True, 'checkedAt': '2026-10-18T03:59:30.000Z', 'stage': 'diagnosing', 'secret': 'must-not-publish'}
            Path(directory, 'repair-public.json').write_text(json.dumps(data), encoding='utf-8')
            summary, delegated = watchdog.repair_summary(config, now)
            self.assertTrue(delegated)
            self.assertNotIn('secret', summary)
            self.assertFalse(watchdog.repair_summary(config, now + dt.timedelta(minutes=16))[1])
            self.assertEqual(watchdog.repair_summary(dict(config, repair_enabled=False), now), (None, False))
            Path(directory, 'repair-public.json').write_text('broken', encoding='utf-8')
            self.assertEqual(watchdog.repair_summary(config, now), (None, False))

    def test_recovery_display_fields_are_whitelisted_without_copying_diagnostics(self):
        now = dt.datetime(2026, 10, 20, 4, 0, tzinfo=dt.timezone.utc)
        with tempfile.TemporaryDirectory() as directory:
            data = {'enabled': True, 'checkedAt': '2026-10-20T03:59:30.000Z',
                    'recovery': {'pending': 2, 'eligible': 0, 'cooling': 1, 'manual': 1,
                                 'nextEligibleAt': '2026-10-20T04:30:00Z', 'rawReceipt': 'must-not-publish'},
                    'diagnosis': {'state': 'stopped', 'reason': '诊断未取得结果', 'prompt': 'must-not-publish'},
                    'fixedRecovery': {'state': 'waiting', 'checkedAt': '2026-10-20T03:59:00Z',
                                      'nextCheckAt': '2026-10-20T04:09:00Z', 'error': 'must-not-publish'},
                    'degradation': {'state': 'persistent_model_failures', 'since': '2026-10-20T01:00:00Z',
                                    'elapsedMinutes': 180, 'recentUnknown': 1, 'recentReleased': 2,
                                    'providerError': 'must-not-publish'},
                    'issues': ['本小时模型调用累计失败达到三次或存在未知结果'],
                    'events': [{'id': str(n), 'startedAt': '2026-10-20T03:00:00Z',
                                'stage': 'recovered', 'issues': ['请求结果待确认'], 'diagnosis': 'must-not-publish'}
                               for n in range(45)]}
            Path(directory, 'repair-public.json').write_text(json.dumps(data), encoding='utf-8')
            summary, active = watchdog.repair_summary({'repair_enabled': True, 'directory': directory}, now)
            self.assertTrue(active)
            self.assertEqual(summary['recovery']['manual'], 1)
            self.assertEqual(summary['diagnosis']['state'], 'stopped')
            self.assertEqual(summary['fixedRecovery']['state'], 'waiting')
            self.assertEqual(summary['degradation'], {'state': 'persistent_model_failures', 'since': '2026-10-20T01:00:00Z',
                                                     'elapsedMinutes': 180, 'recentUnknown': 1, 'recentReleased': 2})
            self.assertEqual(len(summary['events']), 40)
            self.assertEqual(summary['events'][0]['id'], '5')
            self.assertNotIn('must-not-publish', json.dumps(summary))

    def test_service_health_is_separate_from_business_exceptions(self):
        self.sample['queue'] = {'pending': 4, 'failed': 1}
        self.sample['usage']['unknown_hour'] = 1
        self.assertEqual(watchdog.service_health(self.sample)['code'], 'healthy')
        self.assertTrue(watchdog.problems(self.sample))
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'unavailable')
        for field in ['db_ok', 'http_ok']:
            self.assertEqual(watchdog.service_health(dict(self.sample, **{field: False}))['code'], 'unavailable')
        self.assertEqual(watchdog.service_health(dict(self.sample, services={}))['code'], 'unavailable')
        self.assertEqual(watchdog.service_health(dict(self.sample, heartbeat_age=181))['code'], 'unavailable')

    def test_hourly_failures_are_described_as_a_count_and_still_reported(self):
        self.sample['usage']['failed_hour'] = 3
        self.assertEqual(watchdog.problems(self.sample), ['本小时模型调用累计失败达到三次或存在未知结果'])

    def test_verified_later_success_clears_only_the_current_failure_summary(self):
        self.sample['usage'].update(failed_hour=3, unresolved_failed_hour=0)
        original = json.dumps(self.sample)
        self.assertEqual(watchdog.problems(self.sample), [])
        self.assertEqual(self.sample['usage']['failed_hour'], 3)
        self.assertEqual(json.dumps(self.sample), original)
        self.sample['usage']['unresolved_failed_hour'] = 4
        self.assertTrue(any('累计失败' in p for p in watchdog.problems(self.sample)))
        for missing in [None, '0', -1]:
            self.sample['usage']['unresolved_failed_hour'] = missing
            self.assertTrue(any('累计失败' in p for p in watchdog.problems(self.sample)), 'missing evidence fails conservatively')

    def test_later_success_never_clears_current_unknown_failed_or_paused_materials(self):
        self.sample['usage'].update(failed_hour=3, unresolved_failed_hour=0, unknown_hour=1)
        self.assertTrue(any('未知结果' in p for p in watchdog.problems(self.sample)))
        self.sample['usage']['unknown_hour'] = 0
        self.sample['queue']['failed'] = 1
        self.assertTrue(any('有失败材料' in p for p in watchdog.problems(self.sample)))
        self.sample['queue']['failed'] = 0; self.sample['queue']['paused'] = 1
        self.assertTrue(any('循环保护' in p for p in watchdog.problems(self.sample)))

    def test_admission_deadline_is_whitelisted_and_expires_at_the_exact_boundary(self):
        now = dt.datetime(2026, 10, 21, 12, 0, tzinfo=dt.timezone.utc)
        data = {'model': 'gpt-test', 'observedAt': '2026-10-21T11:59:00.000Z',
                'retryAt': '2026-10-21T12:05:00.123Z', 'token': 'must-not-publish'}
        with tempfile.TemporaryDirectory() as directory, patch.object(watchdog, 'ROOT', Path(directory)):
            path = Path(directory, '.data/codex-admission.json'); path.parent.mkdir()
            path.write_text(json.dumps(data), encoding='utf-8')
            expected = {key: data[key] for key in ['model', 'retryAt', 'observedAt']}
            self.assertEqual(watchdog.admission_status(now), expected)
            boundary = now + dt.timedelta(minutes=5, milliseconds=123)
            self.assertEqual(watchdog.admission_status(boundary - dt.timedelta(microseconds=1)), expected)
            self.assertIsNone(watchdog.admission_status(boundary))
            self.assertIsNone(watchdog.admission_status(boundary + dt.timedelta(seconds=1)))

    def test_missing_broken_or_invalid_admission_metadata_is_ignored(self):
        now = dt.datetime(2026, 10, 21, 12, 0, tzinfo=dt.timezone.utc)
        valid = {'model': 'gpt-test', 'observedAt': '2026-10-21T11:59:00.000Z', 'retryAt': '2026-10-21T12:05:00.000Z'}
        with tempfile.TemporaryDirectory() as directory, patch.object(watchdog, 'ROOT', Path(directory)):
            path = Path(directory, '.data/codex-admission.json'); path.parent.mkdir()
            self.assertIsNone(watchdog.admission_status(now))
            for data in [None, [], {}, dict(valid, retryAt='broken'), dict(valid, observedAt='broken'),
                         dict(valid, retryAt=valid['observedAt']), dict(valid, observedAt='2026-10-21T12:02:00.000Z'),
                         dict(valid, model='invalid\nmodel')]:
                with self.subTest(data=data):
                    path.write_text(json.dumps(data), encoding='utf-8')
                    self.assertIsNone(watchdog.admission_status(now))
            path.write_text('broken', encoding='utf-8')
            self.assertIsNone(watchdog.admission_status(now))

    def test_admission_wait_explains_active_work_without_becoming_an_alert(self):
        self.sample['admission'] = {'model': 'gpt-test', 'retryAt': '2026-10-21T12:05:00.000Z',
                                    'observedAt': '2026-10-21T11:59:00.000Z'}
        self.sample['usage']['pending_calls'] = 1
        original = json.dumps(self.sample)
        status = watchdog.processing_status(self.sample)
        self.assertEqual(status['code'], 'waiting_admission')
        self.assertEqual(status['label'], '等待模型准入')
        self.assertEqual(status['resume_at'], self.sample['admission']['retryAt'])
        self.assertIn('已有请求继续执行', status['detail'])
        self.assertEqual(watchdog.problems(self.sample), [])
        self.assertEqual(json.dumps(self.sample), original)
        self.sample['queue']['pending'] = 0; self.sample['usage']['pending_calls'] = 0
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'idle')
        self.sample['admission'] = None
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'idle')

    def test_admission_wait_does_not_hide_real_unknown_stale_failures_or_service_faults(self):
        for change in ['unknown', 'stale', 'failed_calls', 'failed_article', 'paused', 'service', 'database', 'source']:
            with self.subTest(change=change):
                sample = json.loads(json.dumps(self.sample))
                sample['admission'] = {'retryAt': '2026-10-21T12:05:00.000Z'}
                sample['usage']['pending_calls'] = 1
                if change == 'unknown': sample['usage']['unknown_hour'] = 1
                elif change == 'stale': sample['usage']['stale_calls'] = 1
                elif change == 'failed_calls': sample['usage']['failed_hour'] = 3
                elif change == 'failed_article': sample['queue']['failed'] = 1
                elif change == 'paused': sample['queue']['paused'] = 1
                elif change == 'service': sample['services']['worker'] = False
                elif change == 'database': sample['db_ok'] = False
                elif change == 'source': sample['failing_sources'] = 1
                self.assertTrue(watchdog.problems(sample))
                self.assertNotEqual(watchdog.processing_status(sample)['code'], 'waiting_admission')

    def test_new_history_saves_only_live_matching_incidents_and_keeps_legacy_rows_unchanged(self):
        real_path = Path
        for stage in ['waiting_recovery', 'recovered']:
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as directory:
                root = real_path(directory)
                stamp = dt.datetime.now(dt.timezone.utc)
                legacy = {'at': '2026-10-20T01:05:00Z', 'mode': 'hourly', 'status': 'attention',
                          'problems': ['本小时模型调用连续失败或存在未知结果'],
                          'raw_total': 1, 'analysis_total': 1, 'public_total': 1}
                config = {'directory': directory, 'public_directory': str(root / 'public'),
                          'recipient': 'test@example.invalid', 'log_url': 'https://example.invalid/log/', 'repair_enabled': True}
                (root / 'config.json').write_text(json.dumps(config), encoding='utf-8')
                (root / 'state.json').write_text(json.dumps({'history': [legacy], 'alerts': {}}), encoding='utf-8')
                (root / 'repair-public.json').write_text(json.dumps({'enabled': True,
                    'checkedAt': stamp.strftime('%Y-%m-%dT%H:%M:%S.000Z'), 'stage': stage,
                    'incidentId': 'incident-test', 'issues': ['本小时模型调用连续失败或存在未知结果']}), encoding='utf-8')
                sample = dict(self.sample, at=stamp.isoformat(), status='attention',
                              problems=['本小时模型调用累计失败达到三次或存在未知结果'],
                              raw_total=3, analysis_total=2, public_total=2)
                def location(name): return root / 'config.json' if str(name) == '/etc/filmtech-watchdog.json' else real_path(name)
                with patch.object(watchdog, 'Path', side_effect=location), patch.object(watchdog, 'snapshot', return_value=sample), patch.object(watchdog, 'send_email', return_value=True), patch.object(sys, 'argv', ['watchdog', '--mode', 'hourly']):
                    self.assertEqual(watchdog.main(), 0)
                written = json.loads((root / 'state.json').read_text(encoding='utf-8'))
                self.assertEqual(written['history'][0], legacy)
                self.assertEqual(written['history'][1].get('incident_id'), 'incident-test' if stage == 'waiting_recovery' else None)
                self.assertEqual(written['history'][1]['status'], 'attention')
                self.assertEqual(written['history'][1]['delta']['raw_total'], 2)

    def test_watchdog_main_suppresses_duplicate_mail_but_falls_back_when_repair_stalls(self):
        real_path = Path
        for fresh in [True, False]:
            with self.subTest(fresh=fresh), tempfile.TemporaryDirectory() as directory:
                root = real_path(directory)
                stamp = dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=0 if fresh else 20)
                config = {'directory': directory, 'public_directory': str(root / 'public'), 'recipient': 'test@example.invalid',
                          'log_url': 'https://example.invalid/log/', 'repair_enabled': True}
                (root / 'config.json').write_text(json.dumps(config), encoding='utf-8')
                (root / 'repair-public.json').write_text(json.dumps({'enabled': True, 'checkedAt': stamp.strftime('%Y-%m-%dT%H:%M:%S.000Z')}), encoding='utf-8')
                (root / 'state.json').write_text(json.dumps({'history': [], 'alerts': {'日报未按期生成': {'seen': 2, 'last_seen': 0, 'sent': 0}}}), encoding='utf-8')
                sample = dict(self.sample, at=stamp.isoformat(), problems=['日报未按期生成'], status='attention')
                def location(name): return root / 'config.json' if str(name) == '/etc/filmtech-watchdog.json' else real_path(name)
                with patch.object(watchdog, 'Path', side_effect=location), patch.object(watchdog, 'snapshot', return_value=sample), patch.object(watchdog, 'send_email', return_value=True) as mail, patch.object(sys, 'argv', ['watchdog', '--mode', 'sample']):
                    self.assertEqual(watchdog.main(), 0)
                    self.assertEqual(mail.call_count, 0 if fresh else 1)
                    if not fresh:
                        self.assertIn('具体异常', mail.call_args[0][2])
                        self.assertIn('兜底', mail.call_args[0][2])

    def test_failed_material_remains_reported_while_other_work_continues(self):
        self.sample['queue'] = {'pending': 100, 'failed': 1}
        self.sample['usage']['pending_calls'] = 1
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'processing')
        self.assertEqual(watchdog.problems(self.sample), ['有失败材料尚未恢复，请检查处理队列'])
        self.sample['usage']['pending_calls'] = 0
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'hourly_limit')
        self.assertEqual(len(watchdog.problems(self.sample)), 1)
        self.sample['queue']['failed'] = 0
        self.assertEqual(watchdog.problems(self.sample), [])

    def test_stalled_processing_with_available_slots_is_reported(self):
        self.sample['usage']['content_hour'] = 20
        self.assertTrue(any('九十五分钟' in p for p in watchdog.problems(self.sample)))

    def test_future_retry_and_extraction_only_are_not_model_stalls(self):
        self.sample['usage']['content_hour'] = 0
        self.sample['queue'] = {'pending': 1, 'deferred': 1, 'extraction_waiting': 1, 'analysis_ready': 0}
        self.assertEqual(watchdog.problems(self.sample), [])
        self.sample['queue'].update(deferred=0, extraction_ready=1, extraction_ready_age=30)
        self.sample['extraction_age'] = 60
        self.assertEqual(watchdog.problems(self.sample), [])

    def test_new_arrival_after_quiet_period_and_inflight_work_are_not_stalls(self):
        self.sample['usage']['content_hour'] = 0
        self.sample['analysis_age'] = 20000
        self.sample['queue']['analysis_ready_age'] = 30
        self.assertEqual(watchdog.problems(self.sample), [])
        self.sample['queue']['analysis_ready_age'] = 20000
        self.sample['usage']['pending_calls'] = 1
        self.assertEqual(watchdog.problems(self.sample), [])

    def test_overdue_extraction_without_progress_is_still_reported(self):
        self.sample['queue'] = {'pending': 1, 'analysis_ready': 0, 'extraction_ready': 1, 'extraction_ready_age': 6000}
        self.sample['extraction_age'] = 6000
        self.assertEqual(watchdog.problems(self.sample), ['正文提取任务超过九十五分钟未推进'])

    def test_overdue_work_that_never_started_is_still_reported(self):
        self.sample['usage']['content_hour'] = 0
        self.sample['analysis_age'] = None
        self.assertTrue(any('九十五分钟' in p for p in watchdog.problems(self.sample)))
        self.sample['queue'] = {'extraction_ready': 1, 'extraction_ready_age': 6000}
        self.sample['extraction_age'] = None
        self.assertEqual(watchdog.problems(self.sample), ['正文提取任务超过九十五分钟未推进'])

    def test_paused_article_is_visible_while_other_articles_keep_running(self):
        self.sample['queue'] = {'pending': 4, 'paused': 1}
        self.sample['usage']['pending_calls'] = 1
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'processing')
        self.assertTrue(any('循环保护' in p for p in watchdog.problems(self.sample)))
        self.sample['usage']['pending_calls'] = 0
        self.sample['queue']['pending'] = 0
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'paused')

    def test_pause_email_includes_article_reason_and_recovery_action(self):
        sample = {'at': '2026-10-04', 'processing_items': [{'id': 'test-article', 'state': 'paused',
                  'title': '技术演示', 'reason': '无进展交接超限', 'next_action': '核查后恢复'}]}
        body = watchdog.alert_body(sample, ['循环保护'], 'https://example.invalid/log/')
        self.assertIn('/items/test-article', body)
        self.assertIn('无进展交接超限', body)
        self.assertIn('核查后恢复', body)

    def test_daily_exhaustion_with_waiting_articles_is_reported(self):
        self.sample['usage']['day'] = 1000
        self.assertTrue(any('滚动额度耗尽' in p for p in watchdog.problems(self.sample)))

    def test_empty_but_generated_daily_report_is_valid(self):
        self.sample['expected_reports'] = {'daily': '2026-10-01'}
        self.sample['reports'] = [{'kind': 'daily', 'key': '2026-10-01', 'items': 0}]
        self.assertEqual(watchdog.problems(self.sample), [])

    def test_exact_edition_presence_is_independent_of_the_latest_report_card(self):
        for kind, key in [('daily', '2026-10-17'), ('weekly', '2026-W42'), ('monthly', '2026-10')]:
            with self.subTest(kind=kind):
                self.sample['expected_reports'] = {kind: key}
                self.sample['reports'] = [{'kind': kind, 'key': 'another-edition', 'items': 0}]
                self.sample['report_presence'] = {kind: True}
                self.assertEqual(watchdog.problems(self.sample), [])

    def test_missing_exact_edition_still_alerts_regardless_of_report_cards(self):
        for kind, label in [('daily', '日报'), ('weekly', '周报'), ('monthly', '月报')]:
            with self.subTest(kind=kind):
                self.sample['expected_reports'] = {kind: 'due-edition'}
                self.sample['reports'] = [{'kind': kind, 'key': 'due-edition', 'items': 5}]
                for presence in [{kind: False}, {}]:
                    self.sample['report_presence'] = presence
                    self.assertEqual(watchdog.problems(self.sample), [label + '未按期生成'])

    def test_snapshot_passes_due_editions_to_psql_and_preserves_the_grace_period(self):
        def run(command, **kwargs):
            output = 'true' if 'inspect' in command else 'active'
            if 'printenv' in command: output = '40\n2'
            if 'psql' in command:
                expected = json.loads(next(v.split('=', 1)[1] for v in command if v.startswith('expected_reports=')))
                self.assertEqual(kwargs['input'], watchdog.SQL)
                self.assertIn('-i', command)
                self.assertIn('ON_ERROR_STOP=1', command)
                self.assertEqual(expected, due)
                sample = dict(self.sample, report_presence={kind: True for kind in expected})
                sample.pop('expected_reports')
                output = json.dumps(sample)
            return subprocess.CompletedProcess(command, 0, output, '')

        def urlopen(url, **kwargs):
            if '/log/' in url:
                error = urllib.error.HTTPError(url, 401, 'protected', {}, io.BytesIO())
                error.close()
                raise error
            response = MagicMock(); response.__enter__.return_value.status = 200
            return response

        for hour, minute, due in [(8, 59, {}), (9, 0, {'daily': '2027-02-01', 'weekly': '2027-W04', 'monthly': '2027-01'})]:
            with self.subTest(hour=hour, minute=minute), patch.object(watchdog, 'run', side_effect=run), patch.object(watchdog.urllib.request, 'urlopen', side_effect=urlopen):
                sample = watchdog.snapshot(dt.datetime(2027, 2, 1, hour, minute, tzinfo=dt.timezone(dt.timedelta(hours=8))))
                self.assertEqual(sample['expected_reports'], due)
                self.assertEqual(sample['status'], 'ok')

    def test_missing_report_and_stale_heartbeat_are_reported(self):
        self.sample['expected_reports'] = {'daily': '2026-10-01'}
        self.sample['heartbeat_age'] = 300
        self.assertEqual(len(watchdog.problems(self.sample)), 2)

    def test_database_failure_does_not_require_partial_metrics(self):
        self.assertEqual(watchdog.problems({'services': {}, 'http_ok': True, 'db_ok': False}), ['数据库运行统计读取失败'])

    def test_public_log_access_and_unknown_provider_result_are_reported(self):
        self.sample['log_protected'] = False
        self.sample['usage']['unknown_hour'] = 1
        self.assertEqual(len(watchdog.problems(self.sample)), 2)

    def test_mail_timeout_does_not_stop_monitoring(self):
        with patch.object(watchdog, 'run', side_effect=subprocess.TimeoutExpired('test', 30)):
            self.assertFalse(watchdog.send_email({'recipient': 'test@example.invalid'}, 'test', 'test'))

    def test_hourly_wait_explains_release_without_claiming_failure(self):
        self.sample['usage']['content_release_at'] = '2026-10-01T15:00:00+00:00'
        state = watchdog.processing_status(self.sample)
        self.assertEqual(state['code'], 'hourly_limit')
        self.assertEqual(state['resume_at'], self.sample['usage']['content_release_at'])
        self.assertEqual(watchdog.problems(self.sample), [])

    def test_total_hourly_limit_uses_total_release(self):
        self.sample['usage'].update(hour=40, hour_release_at='total', content_release_at='content')
        self.assertEqual(watchdog.processing_status(self.sample)['resume_at'], 'total')

    def test_daily_limit_takes_precedence_over_hourly_wait(self):
        self.sample['usage'].update(day=1000, day_release_at='daily')
        state = watchdog.processing_status(self.sample)
        self.assertEqual(state['code'], 'daily_limit')
        self.assertEqual(state['resume_at'], 'daily')

    def test_in_flight_call_is_processing_even_when_slots_are_full(self):
        self.sample['usage']['pending_calls'] = 1
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'processing')

    def test_pending_and_failed_materials_are_not_conflated(self):
        self.sample['queue'] = {'pending': 0, 'failed': 4}
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'failed')
        self.sample['queue']['failed'] = 0
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'idle')

    def test_retry_wait_and_available_queue_are_distinct(self):
        self.sample['usage']['content_hour'] = 20
        self.sample['queue'] = {'pending': 4, 'deferred': 4, 'retry_at': 'retry'}
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'retry')
        self.assertEqual(watchdog.processing_status(self.sample)['resume_at'], 'retry')
        self.sample['queue']['deferred'] = 3
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'queued')

    def test_service_failure_and_unknown_outcome_are_not_normal_waits(self):
        self.sample['services']['worker'] = False
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'unavailable')
        self.sample['services']['worker'] = True
        self.sample['usage']['unknown_hour'] = 1
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'unavailable')

    def test_live_hourly_configuration_controls_status_and_stall_check(self):
        self.sample.update(hour_limit=50, content_hour_limit=48)
        self.assertEqual(watchdog.processing_status(self.sample)['code'], 'queued')
        self.assertTrue(any('九十五分钟' in p for p in watchdog.problems(self.sample)))

if __name__ == '__main__': unittest.main()
