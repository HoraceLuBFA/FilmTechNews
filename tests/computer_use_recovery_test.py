import importlib.util
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('recovery', Path(__file__).resolve().parents[1] / 'scripts/computer-use-recover.py')
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.path = self.root / 'session.jsonl'
        self.started = '2026-01-01T00:00:00+00:00'

    def evidence(self, text='Sky Computer Use request timed out', namespace='mcp__cua_repl'):
        rows = [
            {'type': 'response_item', 'payload': {'type': 'function_call', 'call_id': 'call-test', 'namespace': namespace, 'name': 'js'}},
            {'type': 'response_item', 'timestamp': '2026-01-01T00:01:00Z', 'payload': {'type': 'function_call_output', 'call_id': 'call-test', 'output': [{'type': 'input_text', 'text': text}]}},
        ]
        self.path.write_text('\n'.join(json.dumps(x) for x in rows))

    def read(self, **kwargs):
        return recovery.read_timeout_evidence(self.path, 'call-test', kwargs.get('started_at', self.started), self.root)

    def test_actual_native_timeout_is_accepted(self):
        self.evidence()
        self.assertEqual(self.read()['call_id'], 'call-test')

    def test_user_changed_state_does_not_trigger_recovery(self):
        self.evidence("The user changed '/Applications/Search.app'. Re-query the latest state.")
        with self.assertRaisesRegex(ValueError, 'did not report'):
            self.read()

    def test_capture_permission_denial_does_not_trigger_recovery(self):
        self.evidence('Computer Use server error -10005: SCStreamErrorDomain Code=-3801')
        with self.assertRaisesRegex(ValueError, 'did not report'):
            self.read()

    def test_old_failure_cannot_restart_new_helper(self):
        self.evidence()
        with self.assertRaisesRegex(ValueError, 'current helper lifetime'):
            self.read(started_at='2026-01-01T00:02:00+00:00')

    def test_quoted_or_printed_error_is_not_evidence(self):
        self.evidence('Example: Sky Computer Use request timed out')
        with self.assertRaises(ValueError):
            self.read()
        self.evidence(namespace='functions')
        with self.assertRaises(ValueError):
            self.read()

    def test_file_outside_session_root_is_rejected(self):
        self.evidence()
        with self.assertRaisesRegex(ValueError, 'actual local'):
            recovery.read_timeout_evidence(self.path, 'call-test', self.started, self.root / 'other')

    def test_changed_pid_is_never_signalled(self):
        expected = {'pid': 123, 'started_at': self.started}
        with patch.object(recovery, 'find_helper', return_value={'pid': 124, 'started_at': self.started}), patch.object(recovery.os, 'kill') as kill:
            with self.assertRaises(ValueError):
                recovery.terminate_expected(expected)
            kill.assert_not_called()

    def test_normal_termination_does_not_signal_replacement(self):
        expected = {'pid': 123, 'started_at': self.started}
        with patch.object(recovery, 'find_helper', side_effect=[expected, {'pid': 124, 'started_at': self.started}]), patch.object(recovery.os, 'kill') as kill:
            recovery.terminate_expected(expected)
            kill.assert_called_once_with(123, recovery.signal.SIGTERM)

    def test_evidence_rejection_does_not_sample_or_terminate(self):
        with patch.object(recovery, 'RUNTIME', self.root), patch.object(recovery, 'find_helper', return_value={'pid': 123, 'started_at': self.started}), patch.object(recovery, 'verify_helper', return_value={}), patch.object(recovery, 'read_timeout_evidence', side_effect=ValueError('old evidence')), patch.object(recovery, 'terminate_expected') as terminate, patch.object(recovery, 'run') as run:
            with self.assertRaises(ValueError):
                recovery.recover(123, self.path, 'call-test')
            terminate.assert_not_called()
            run.assert_not_called()

    def test_activity_during_sampling_prevents_termination(self):
        helper = {'pid': 123, 'started_at': self.started}
        with patch.object(recovery, 'RUNTIME', self.root), patch.object(recovery, 'find_helper', return_value=helper), patch.object(recovery, 'verify_helper', return_value={}), patch.object(recovery, 'read_timeout_evidence', return_value={}), patch.object(recovery, 'terminate_expected') as terminate, patch.object(recovery, 'run'):
            with self.assertRaisesRegex(ValueError, 'New Computer Use activity'):
                recovery.recover(123, self.path, 'call-test', lambda: False)
            terminate.assert_not_called()


class WatchTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.path = self.root / 'session.jsonl'
        self.now = 1791381600.0
        self.state = {'version': 1, 'enabled_at': self.now - 300, 'cursors': {}, 'pending': {},
                      'failure': None, 'last_activity': 0, 'attempts': [], 'checks': 0}
        self.helper = {'pid': 123, 'started_at': datetime.fromtimestamp(self.now - 240, timezone.utc).isoformat()}

    def result(self, offset=-120, status='failed', text=recovery.TIMEOUT_TEXT,
               is_error=True, kind='computerUse', call_id='call-watch'):
        return {'type': 'event_msg', 'timestamp': datetime.fromtimestamp(self.now + offset, timezone.utc).isoformat(),
                'payload': {'item': {'type': 'McpToolCall', 'server': 'cua_repl', 'tool': 'js', 'id': call_id,
                           'status': status, 'result': {'isError': is_error,
                           'content': [{'type': 'text', 'text': text}],
                           '_meta': {'codex/toolSurface': {'kind': kind}}}}}}

    def consume(self, **kwargs):
        recovery.consume_item(self.state, self.result(**kwargs), self.path, self.now)

    def decide(self):
        return recovery.watch_decision(self.state, self.helper, self.now)

    def test_idle_real_native_error_can_recover(self):
        self.consume()
        self.assertEqual(self.decide(), 'recover')

    def test_printing_timeout_text_as_success_cannot_trigger_recovery(self):
        self.consume(status='completed', is_error=False)
        self.assertEqual(self.decide(), 'no-unresolved-native-timeout')

    def test_native_success_supersedes_failure_but_extension_success_does_not(self):
        self.consume()
        self.consume(offset=-110, status='completed', is_error=False, kind='browserUse')
        self.assertEqual(self.decide(), 'recover')
        self.consume(offset=-100, status='completed', is_error=False)
        self.assertEqual(self.decide(), 'no-unresolved-native-timeout')

    def test_permission_and_user_state_errors_supersede_old_timeout(self):
        for text in ['SCStreamErrorDomain Code=-3801', 'The user changed the page']:
            self.consume()
            self.consume(offset=-100, text=text)
            self.assertIsNone(self.state['failure'])

    def test_delayed_older_failure_does_not_override_new_success(self):
        self.consume(offset=-100, status='completed', is_error=False)
        self.consume(offset=-120)
        self.assertIsNone(self.state['failure'])

    def test_preinstall_failure_is_ignored(self):
        self.consume(offset=-400)
        self.assertIsNone(self.state['failure'])

    def test_pending_call_and_recent_activity_both_block_recovery(self):
        self.consume()
        self.state['pending']['another-call'] = self.now - 100
        self.assertEqual(self.decide(), 'computer-use-active')
        self.state['pending'].clear()
        self.state['last_activity'] = self.now - 20
        self.assertEqual(self.decide(), 'computer-use-active')

    def test_old_helper_and_expired_failure_cannot_be_recovered(self):
        self.consume()
        self.helper['started_at'] = datetime.fromtimestamp(self.now - 110, timezone.utc).isoformat()
        self.assertEqual(self.decide(), 'stale-evidence')
        self.helper['started_at'] = datetime.fromtimestamp(self.now - 2000, timezone.utc).isoformat()
        self.now += recovery.EVIDENCE_SECONDS
        self.assertEqual(self.decide(), 'stale-evidence')

    def test_cooldown_and_daily_cap(self):
        self.consume()
        self.state['attempts'] = [self.now - 1000]
        self.assertEqual(self.decide(), 'cooldown')
        self.state['attempts'] = [self.now - 1900, self.now - 4000, self.now - 8000]
        self.assertEqual(self.decide(), 'daily-limit')

    def test_partial_result_is_not_lost_and_cursor_avoids_reprocessing(self):
        row = json.dumps(self.result())
        self.path.write_text(row)
        with patch.object(recovery, 'session_files', return_value=[self.path]):
            recovery.scan_sessions(self.state, self.now)
            self.assertIsNone(self.state['failure'])
            self.assertEqual(self.state['cursors'][str(self.path)]['offset'], 0)
            with self.path.open('a') as target:
                target.write('\n')
            recovery.scan_sessions(self.state, self.now)
            self.assertIsNotNone(self.state['failure'])
            self.state['failure'] = None
            recovery.scan_sessions(self.state, self.now)
            self.assertIsNone(self.state['failure'])

    def test_installation_baseline_skips_existing_errors(self):
        self.path.write_text(json.dumps(self.result()) + '\n')
        with patch.object(recovery, 'session_files', return_value=[self.path]):
            baseline = recovery.new_watch_state(self.now)
            recovery.scan_sessions(baseline, self.now)
            self.assertIsNone(baseline['failure'])
            self.assertEqual(baseline['cursors'][str(self.path)]['offset'], self.path.stat().st_size)

    def test_multiple_helpers_and_signature_failure_never_signal(self):
        self.consume()
        recovery.write_json(self.root / 'watch-state.json', self.state)
        with patch.object(recovery, 'RUNTIME', self.root), patch.object(recovery, 'session_files', return_value=[]), patch.object(recovery.time, 'time', return_value=self.now), patch.object(recovery, 'find_helper', side_effect=ValueError('Multiple helper processes found')), patch.object(recovery, 'recover') as recover:
            recovery.watch_once()
            recover.assert_not_called()
        with patch.object(recovery, 'RUNTIME', self.root), patch.object(recovery, 'session_files', return_value=[]), patch.object(recovery.time, 'time', return_value=self.now), patch.object(recovery, 'find_helper', return_value=self.helper), patch.object(recovery, 'verify_helper', side_effect=ValueError('signature mismatch')), patch.object(recovery, 'terminate_expected') as terminate:
            recovery.watch_once()
            terminate.assert_not_called()

    def test_attempt_is_durable_before_recovery_and_not_repeated(self):
        self.consume()
        recovery.write_json(self.root / 'watch-state.json', self.state)
        with patch.object(recovery, 'RUNTIME', self.root), patch.object(recovery, 'session_files', return_value=[]), patch.object(recovery.time, 'time', return_value=self.now), patch.object(recovery, 'find_helper', return_value=self.helper), patch.object(recovery, 'recover', return_value={'status': 'terminated-awaiting-ui-verification'}) as recover:
            recovery.watch_once()
            recovery.watch_once()
            recover.assert_called_once()
            saved = json.loads((self.root / 'watch-state.json').read_text())
            self.assertEqual(saved['attempts'], [self.now])
            self.assertEqual(saved['last_status'], 'no-unresolved-native-timeout')

    def test_launch_agent_is_periodic_without_keepalive_or_root(self):
        definition = recovery.agent_definition('/opt/homebrew/bin/python3')
        self.assertEqual(definition['StartInterval'], 60)
        self.assertNotIn('KeepAlive', definition)
        self.assertNotIn('UserName', definition)
        self.assertEqual(definition['ProgramArguments'][-1], 'watch')


if __name__ == '__main__':
    unittest.main()
