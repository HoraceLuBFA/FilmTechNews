#!/usr/bin/env python3
"""Inspect the macOS Computer Use helper; recover only from current tool evidence."""
import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import signal
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
SUPPORT = Path.home() / 'Library/Application Support/ComputerUseRecovery'
RUNTIME = SUPPORT / 'runtime'
HELPER_APP = Path.home() / '.codex/computer-use/Codex Computer Use.app'
HELPER = HELPER_APP / 'Contents/MacOS/SkyComputerUseService'
BUNDLED_APP = Path('/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/@oai/sky/Codex Computer Use.app')
SESSION_ROOT = Path.home() / '.codex/sessions'
LABEL = 'com.lumenghe.computer-use-recovery'
AGENT = Path.home() / 'Library/LaunchAgents' / f'{LABEL}.plist'
INSTALLED_SCRIPT = SUPPORT / 'computer-use-recover.py'
LOG = Path.home() / 'Library/Logs/ComputerUseRecovery.log'
INTERVAL = 60
QUIET_SECONDS = 90
EVIDENCE_SECONDS = 600
COOLDOWN_SECONDS = 1800
DAILY_LIMIT = 3
TIMEOUT_TEXT = 'Sky Computer Use request timed out'


def run(*command):
    return subprocess.run(command, check=True, capture_output=True, text=True,
                          timeout=15, env={**os.environ, 'LC_ALL': 'C'})


def find_helper():
    found = []
    for line in run('/bin/ps', '-axo', 'pid=,uid=,lstart=,comm=').stdout.splitlines():
        parts = line.split(maxsplit=7)
        if len(parts) != 8 or parts[7] != str(HELPER):
            continue
        if int(parts[1]) != os.getuid():
            raise ValueError('Helper is owned by another user; refusing recovery.')
        started = datetime.strptime(' '.join(parts[2:7]), '%a %b %d %H:%M:%S %Y').astimezone()
        found.append({'pid': int(parts[0]), 'started_at': started.isoformat()})
    if len(found) > 1:
        raise ValueError('Multiple helper processes found; inspect them before recovery.')
    return found[0] if found else None


def verify_helper():
    active = HELPER.read_bytes()
    bundled = (BUNDLED_APP / 'Contents/MacOS/SkyComputerUseService').read_bytes()
    if active != bundled:
        raise ValueError('Installed helper differs from the bundled helper; refusing recovery.')
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', str(HELPER_APP))
    info = plistlib.loads((HELPER_APP / 'Contents/Info.plist').read_bytes())
    return {'version': info['CFBundleShortVersionString'],
            'sha256': hashlib.sha256(active).hexdigest()}


def read_timeout_evidence(path, call_id, started_at, session_root=SESSION_ROOT):
    path = path.resolve()
    if not path.is_relative_to(session_root.resolve()) or path.suffix != '.jsonl':
        raise ValueError('Evidence must be an actual local Codex session JSONL.')
    matching_call = False
    with path.open() as source:
        for line in source:
            item = json.loads(line)
            if item.get('type') != 'response_item':
                continue
            payload = item.get('payload', {})
            if payload.get('call_id') != call_id:
                continue
            if payload.get('type') == 'function_call':
                matching_call = payload.get('namespace') == 'mcp__cua_repl' and payload.get('name') == 'js'
            elif payload.get('type') == 'function_call_output' and matching_call:
                output = payload.get('output', '')
                blocks = [output] if isinstance(output, str) else [x.get('text', '') for x in output if isinstance(x, dict)]
                if not any('Sky Computer Use request timed out' == text.strip()
                           for block in blocks for text in block.splitlines()):
                    raise ValueError('This call did not report a native request timeout.')
                failed_at = datetime.fromisoformat(item['timestamp'].replace('Z', '+00:00'))
                started = datetime.fromisoformat(started_at)
                if failed_at < started or failed_at > datetime.now(timezone.utc):
                    raise ValueError('Timeout does not belong to the current helper lifetime.')
                return {'call_id': call_id, 'failed_at': failed_at.isoformat()}
    raise ValueError('Matching native timeout tool result was not found.')


def terminate_expected(expected):
    if find_helper() != expected:
        raise ValueError('Helper changed after diagnosis; refusing to signal a different process.')
    os.kill(expected['pid'], signal.SIGTERM)
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if find_helper() != expected:
            return
        time.sleep(0.25)
    raise RuntimeError('Helper did not exit after SIGTERM; no force-kill was attempted.')


def recover(expected_pid, evidence_file, call_id, precondition=None):
    RUNTIME.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (RUNTIME / 'recovery.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        helper = find_helper()
        if helper is None or helper['pid'] != expected_pid:
            raise ValueError('Expected helper PID is no longer current.')
        binary = verify_helper()
        evidence = read_timeout_evidence(evidence_file, call_id, helper['started_at'])
        # Capture the failing process before restarting; never capture browser content.
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        sample_path = RUNTIME / f'{stamp}-{expected_pid}-sample.txt'
        run('/usr/bin/sample', str(expected_pid), '2', '10', '-file', str(sample_path))
        receipt_path = RUNTIME / f'{stamp}-{expected_pid}-recovery.json'
        receipt = {'helper': helper, 'binary': binary, 'evidence': evidence, 'status': 'sampled'}
        receipt_path.write_text(json.dumps(receipt, indent=2) + '\n')
        if precondition is not None and not precondition():
            raise ValueError('New Computer Use activity appeared during sampling; refusing recovery.')
        terminate_expected(helper)
        receipt['status'] = 'terminated-awaiting-ui-verification'
        receipt_path.write_text(json.dumps(receipt, indent=2) + '\n')
        return {'status': receipt['status'], 'receipt': str(receipt_path),
                'next': 'Reset cua_repl, reacquire the app, and verify state, click and screenshot.'}


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, indent=2) + '\n')
    temporary.chmod(0o600)
    temporary.replace(path)


def session_files(now):
    # Old date directories can contain sessions still active days later.
    # Inspect file metadata, then read only appended records from the last day.
    return sorted(path for path in SESSION_ROOT.rglob('*.jsonl') if path.stat().st_mtime >= now - 86400)


def new_watch_state(now):
    cursors = {}
    for path in session_files(now):
        stat = path.stat()
        cursors[str(path)] = {'offset': stat.st_size, 'inode': stat.st_ino}
    return {'version': 1, 'enabled_at': now, 'cursors': cursors, 'pending': {},
            'failure': None, 'last_activity': 0, 'attempts': [], 'checks': 0}


def consume_item(state, row, path, now):
    timestamp = datetime.fromisoformat(row['timestamp'].replace('Z', '+00:00')).timestamp()
    if timestamp < state['enabled_at'] or timestamp > now:
        return
    payload = row.get('payload', {})
    if row.get('type') == 'response_item' and payload.get('type') == 'function_call':
        if payload.get('namespace') == 'mcp__cua_repl' and payload.get('name') == 'js':
            state['pending'][payload['call_id']] = timestamp
            state['last_activity'] = max(state['last_activity'], timestamp)
        return
    item = payload.get('item', {})
    if row.get('type') != 'event_msg' or item.get('type') != 'McpToolCall':
        return
    if item.get('server') != 'cua_repl' or item.get('tool') != 'js':
        return
    if item.get('status') not in ('completed', 'failed'):
        return
    state['pending'].pop(item['id'], None)
    state['last_activity'] = max(state['last_activity'], timestamp)
    result = item.get('result', {})
    surface = result.get('_meta', {}).get('codex/toolSurface', {})
    if surface.get('kind') != 'computerUse':
        return  # An extension success is not a native-helper health check.
    previous = state.get('native_result_at', 0)
    if timestamp < previous:
        return
    state['native_result_at'] = timestamp
    exact_timeout = any(block.get('type') == 'text' and block.get('text', '').strip() == TIMEOUT_TEXT
                        for block in result.get('content', []))
    if item['status'] == 'failed' and result.get('isError') is True and exact_timeout:
        state['failure'] = {'call_id': item['id'], 'failed_at': timestamp, 'session': str(path)}
    else:
        state['failure'] = None  # Success or a different native error supersedes the old timeout.


def scan_sessions(state, now):
    files = session_files(now)
    active_paths = set(map(str, files))
    state['cursors'] = {key: value for key, value in state['cursors'].items() if key in active_paths}
    remaining = 16 * 1024 * 1024
    for path in files:
        stat = path.stat()
        cursor = state['cursors'].setdefault(str(path), {'offset': 0, 'inode': stat.st_ino})
        if cursor['inode'] != stat.st_ino or cursor['offset'] > stat.st_size:
            cursor.update(offset=0, inode=stat.st_ino)
        with path.open('rb') as source:
            source.seek(cursor['offset'])
            while remaining > 0:
                before = source.tell()
                line = source.readline()
                if not line:
                    break
                if not line.endswith(b'\n'):
                    source.seek(before)  # Do not consume a partially written tool result.
                    break
                remaining -= len(line)
                cursor['offset'] = source.tell()
                if b'mcp__cua_repl' not in line and b'McpToolCall' not in line:
                    continue
                consume_item(state, json.loads(line), path, now)
        if remaining <= 0:
            return False  # Unread activity must never be followed by a signal.
    state['pending'] = {key: value for key, value in state['pending'].items()
                        if now - value <= EVIDENCE_SECONDS}
    return True


def watch_decision(state, helper, now):
    if helper is None:
        return 'helper-not-running'
    failure = state['failure']
    if not failure:
        return 'no-unresolved-native-timeout'
    started = datetime.fromisoformat(helper['started_at']).timestamp()
    if not started <= failure['failed_at'] <= now or now - failure['failed_at'] > EVIDENCE_SECONDS:
        return 'stale-evidence'
    if state['pending'] or now - state['last_activity'] < QUIET_SECONDS:
        return 'computer-use-active'
    attempts = [value for value in state['attempts'] if now - value < 86400]
    if attempts and now - max(attempts) < COOLDOWN_SECONDS:
        return 'cooldown'
    if len(attempts) >= DAILY_LIMIT:
        return 'daily-limit'
    return 'recover'


def watch_once():
    RUNTIME.mkdir(parents=True, exist_ok=True, mode=0o700)
    state_path = RUNTIME / 'watch-state.json'
    with (RUNTIME / 'watch.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        now = time.time()
        state = json.loads(state_path.read_text()) if state_path.exists() else new_watch_state(now)
        previous = state.get('last_status')
        complete = scan_sessions(state, now)
        try:
            helper = find_helper() if complete else None
            decision = watch_decision(state, helper, now) if complete else 'catching-up'
            if decision == 'recover':
                failure = state['failure'].copy()
                # Persist the attempt before signalling, including when recovery fails.
                state['attempts'] = [value for value in state['attempts'] if now - value < 86400] + [now]
                write_json(state_path, state)

                def still_idle():
                    current = time.time()
                    return (scan_sessions(state, current) and state['failure'] == failure
                            and not state['pending'] and current - state['last_activity'] >= QUIET_SECONDS)

                recovered = recover(helper['pid'], Path(failure['session']), failure['call_id'], still_idle)
                state['last_recovery'] = {'at': now, **recovered}
                state['failure'] = None
                decision = recovered['status']
        except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
            # Diagnostics contain only our own error text, never session content.
            decision = f'blocked: {error}'
        state.update(last_status=decision, last_check=now, checks=state['checks'] + 1)
        write_json(state_path, state)
        if decision != previous:
            print(json.dumps({'at': datetime.now(timezone.utc).isoformat(), 'status': decision}), flush=True)
        return state


def agent_definition(python):
    return {'Label': LABEL, 'ProgramArguments': [python, '-I', '-B', str(INSTALLED_SCRIPT), 'watch'],
            'WorkingDirectory': str(SUPPORT), 'StartInterval': INTERVAL, 'RunAtLoad': True,
            'ProcessType': 'Background', 'ThrottleInterval': INTERVAL, 'Umask': 0o077,
            'StandardOutPath': str(LOG), 'StandardErrorPath': str(LOG)}


def install_agent():
    SUPPORT.mkdir(parents=True, exist_ok=True, mode=0o700)
    RUNTIME.mkdir(parents=True, exist_ok=True, mode=0o700)
    AGENT.parent.mkdir(parents=True, exist_ok=True)
    LOG.parent.mkdir(parents=True, exist_ok=True)
    if AGENT.exists() or INSTALLED_SCRIPT.exists():
        raise ValueError('Installation already exists; uninstall the agent before replacing its files.')
    definition = agent_definition(shutil.which('python3') or sys.executable)
    shutil.copyfile(Path(__file__), INSTALLED_SCRIPT)
    INSTALLED_SCRIPT.chmod(0o600)
    AGENT.write_bytes(plistlib.dumps(definition))
    AGENT.chmod(0o600)
    # Ignore all pre-install failures; preserve cooldown if this is a reinstall.
    now = time.time()
    state = new_watch_state(now)
    state_path = RUNTIME / 'watch-state.json'
    if state_path.exists():
        state['attempts'] = json.loads(state_path.read_text()).get('attempts', [])
    write_json(state_path, state)
    run('/usr/bin/plutil', '-lint', str(AGENT))
    run('/bin/launchctl', 'enable', f'gui/{os.getuid()}/{LABEL}')
    run('/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', str(AGENT))
    return {'installed': str(AGENT), 'interval_seconds': INTERVAL, 'runtime': str(RUNTIME)}


def uninstall_agent():
    if AGENT.exists():
        definition = plistlib.loads(AGENT.read_bytes())
        if (definition.get('Label') != LABEL
                or definition.get('ProgramArguments', [])[1:] != ['-I', '-B', str(INSTALLED_SCRIPT), 'watch']):
            raise ValueError('Unexpected agent definition; refusing to remove it.')
        # bootout may report that an already stopped job is not loaded.
        stopped = subprocess.run(['/bin/launchctl', 'bootout', f'gui/{os.getuid()}/{LABEL}'],
                                 capture_output=True, text=True, timeout=15)
        if stopped.returncode:
            loaded = subprocess.run(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{LABEL}'],
                                    capture_output=True, text=True, timeout=15)
            if loaded.returncode == 0:
                raise RuntimeError('Agent is still loaded; installation files were retained.')
        AGENT.unlink()
    INSTALLED_SCRIPT.unlink(missing_ok=True)
    return {'uninstalled': LABEL, 'retained': 'diagnostic samples, state and logs'}


def agent_status():
    status = subprocess.run(['/bin/launchctl', 'print', f'gui/{os.getuid()}/{LABEL}'],
                            capture_output=True, text=True, timeout=15)
    fields = [line.strip() for line in status.stdout.splitlines()
              if line.strip().startswith(('state =', 'runs =', 'last exit code =', 'run interval ='))]
    state_path = RUNTIME / 'watch-state.json'
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    return {'label': LABEL, 'loaded': status.returncode == 0, 'launchd': fields,
            'checks': state.get('checks'), 'last_check': state.get('last_check'),
            'last_status': state.get('last_status'), 'last_recovery': state.get('last_recovery'),
            'runtime': str(RUNTIME), 'log': str(LOG)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('inspect')
    for name in ['watch', 'install-agent', 'status-agent', 'uninstall-agent']:
        commands.add_parser(name)
    repair = commands.add_parser('recover')
    repair.add_argument('--pid', type=int, required=True)
    repair.add_argument('--evidence', type=Path, required=True)
    repair.add_argument('--call-id', required=True)
    args = parser.parse_args()
    try:
        if args.command == 'inspect':
            result = {'process': find_helper(), 'binary': verify_helper(),
                      'ui_health': 'not tested; process existence is not a health check'}
        elif args.command == 'recover':
            result = recover(args.pid, args.evidence, args.call_id)
        elif args.command == 'watch':
            watch_once()
            return
        elif args.command == 'install-agent':
            result = install_agent()
        elif args.command == 'uninstall-agent':
            result = uninstall_agent()
        else:
            result = agent_status()
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        parser.exit(1, f'Recovery not completed: {error}\n')


if __name__ == '__main__':
    main()
