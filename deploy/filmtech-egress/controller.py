"""Supervise the FilmTechNews-only proxy, using the host's existing FlowerCloud subscription."""
import concurrent.futures
import fcntl
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.parse import quote

PRIMARY = "Tencent-FlowerCloud"
STANDBY = "Mac-mini"
CONTENT = "https://www.gstatic.com/generate_204"
MODEL = "https://chatgpt.com/backend-api/codex/responses"


def log(event, **fields):
    print(json.dumps(dict(event=event, **fields), ensure_ascii=True), flush=True)


def api(conn, path, method="GET", data=None, headers=None):
    try:
        conn.request(method, path, None if data is None else json.dumps(data),
                     dict({"Content-Type": "application/json"}, **(headers or {})))
        response = conn.getresponse()
        body = response.read()
        if response.status // 100 != 2:
            raise ValueError("controller HTTP {}".format(response.status))
        return json.loads(body) if body.strip() else {}
    finally:
        conn.close()


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=5)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def http_status(port, url):
    check = subprocess.run(["/usr/bin/curl", "-q", "--silent", "--output", "/dev/null",
                            "--connect-timeout", "4", "--max-time", "7", "--noproxy", "",
                            "--proxy", "http://127.0.0.1:{}".format(port),
                            "--write-out", "%{http_code}", url], stdout=subprocess.PIPE)
    return check.stdout.decode("ascii") if check.returncode == 0 else "000"


def listening(port):
    try:
        with socket.create_connection(("127.0.0.1", port), 0.5):
            return True
    except OSError:
        return False


def probe(port):
    if not listening(port):
        return {"ok": False, "listener": False}
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        content = pool.submit(http_status, port, CONTENT)
        model = pool.submit(http_status, port, MODEL)
        web, auth = content.result(), model.result()
    if web != "204":
        web = http_status(port, "https://www.newsshooter.com/feed/")
    # GET has no body, credentials or model call. An application limit is a reachable service.
    ok = web in ("200", "204") and auth in ("200", "401", "403", "405", "429")
    return {"ok": ok, "content": web, "model": auth}


def service_active(unit):
    return subprocess.call(["systemctl", "is-active", "--quiet", unit]) == 0


def unit_action(action, unit):
    result = subprocess.run(["systemctl", "--no-block", action, unit], stderr=subprocess.PIPE)
    if result.returncode:
        log("unit-command-failed", action=action, unit=unit, status=result.returncode)
    return result.returncode == 0


def connections(port):
    """Count accepted streams, including half-closed connections still draining."""
    count = 0
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        for line in Path(table).read_text().splitlines()[1:]:
            fields = line.split()
            if int(fields[1].split(":")[1], 16) == port and fields[3] in ("01", "04", "05", "08", "09", "0B"):
                count += 1
    return count


def record_sample(state, ok, now):
    key = "good" if ok else "bad"
    other = "bad" if ok else "good"
    state[other] = 0
    state.pop(other + "_since", None)
    state[key + "_since"] = min(now, state.get(key + "_since", now))
    state[key] = min(1000, state.get(key, 0) + 1)


def save(path, state):
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".state-")
    try:
        with os.fdopen(fd, "w") as output:
            json.dump(state, output, sort_keys=True)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(tmp, str(path))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


class Supervisor:
    directory = Path("/var/lib/filmtech-egress")
    controller = "/run/filmtech-egress/router.sock"
    main_port, standby_port = 7890, 17891
    main_unit, standby_unit = "mihomo.service", "filmtech-macmini-egress.service"
    bad_seconds, good_seconds, drain_grace, repair_interval = 25, 55, 60, 300

    def router(self, method="GET", data=None):
        return api(UnixHTTP(self.controller), "/proxies/FilmTech", method, data)

    def select(self, name):
        self.router("PUT", {"name": name})
        if self.router()["now"] != name:
            raise RuntimeError("router selection verification failed")
        log("route-change", route=name)

    def standby(self):
        if not service_active(self.standby_unit):
            unit_action("start", self.standby_unit)
        for _ in range(12):
            if listening(self.standby_port):
                break
            time.sleep(0.5)
        return probe(self.standby_port)

    def main_api(self, path, method="GET", data=None):
        # The authenticated host controller is only contacted over loopback.
        import yaml
        with open("/etc/mihomo/config.yaml", encoding="utf-8") as src:
            config = yaml.safe_load(src)
        host, port = config["external-controller"].rsplit(":", 1)
        if host != "127.0.0.1":
            raise ValueError("expected loopback primary controller")
        headers = {"Authorization": "Bearer " + config["secret"]}
        return api(http.client.HTTPConnection(host, int(port), timeout=7), path, method, data, headers)

    def repair(self, state, covered):
        if not service_active(self.main_unit):
            unit_action("start", self.main_unit)
            return "start-primary"
        if covered and not listening(self.main_port):
            # A running unit with a dead listener can be restarted behind the verified standby.
            now = int(time.time())
            if now - state.get("last_restart", 0) < 900:
                return "waiting-primary-listener"
            test = subprocess.run(["/usr/local/bin/mihomo", "-t", "-d", "/etc/mihomo",
                                   "-f", "/etc/mihomo/config.yaml"], timeout=15,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if test.returncode != 0:
                return "invalid-primary-config"
            if not listening(self.main_port):
                state["last_restart"] = now
                unit_action("try-restart", self.main_unit)
                return "restart-primary-listener"
        try:
            self.main_api("/cache/dns/flush", "POST")
            flushed = True
        except (OSError, ValueError, http.client.HTTPException):
            flushed = False
        checked = probe(self.main_port)
        if checked["ok"]:
            return "flush-dns" if flushed else "probe-primary"
        if not covered and all(checked.get(k, "000") != "000" for k in ("content", "model")):
            return "await-upstream-response"
        # Change only the currently used US group. Keep another operator's selection intact.
        for group in ("OpenAI", "Final"):
            if self.main_api("/proxies/" + group)["now"] != "Proxies":
                return "custom-selection"
        if self.main_api("/proxies/Proxies")["now"] != "US":
            return "custom-selection"
        path = "/proxies/US"
        group = self.main_api(path)
        original = group["now"]
        peers = [peer for peer in group["all"] if peer != original]
        if not peers:
            return "no-alternative"
        start = state.get("candidate", 0) % len(peers)
        for offset in range(min(3, len(peers))):
            i = (start + offset) % len(peers)
            state["candidate"] = i + 1
            peer = peers[i]
            try:
                result = self.main_api("/proxies/" + quote(peer, safe="") +
                                       "/delay?timeout=3500&url=" + quote(CONTENT, safe=""))
            except (OSError, ValueError, http.client.HTTPException):
                continue
            if not result.get("delay"):
                continue
            if self.main_api(path)["now"] != original:
                return "selection-changed"
            self.main_api(path, "PUT", {"name": peer})
            try:
                if probe(self.main_port)["ok"]:
                    return "selected-verified-us-peer"
            except Exception:
                if self.main_api(path)["now"] == peer:
                    self.main_api(path, "PUT", {"name": original})
                raise
            if self.main_api(path)["now"] != peer:
                return "selection-changed"
            self.main_api(path, "PUT", {"name": original})
        return "await-primary"

    def tick(self, state):
        now = int(time.time())
        route = self.router()["now"]
        if route not in (PRIMARY, STANDBY):
            raise RuntimeError("unexpected egress selection")
        previous = state.get("status")
        primary = probe(self.main_port)
        record_sample(state, primary["ok"], now)
        failed = state["bad"] >= 2 and now - state["bad_since"] >= self.bad_seconds
        steady = state["good"] >= 3 and now - state["good_since"] >= self.good_seconds
        standby = None
        if route == STANDBY or failed:
            standby = self.standby()
            if route == PRIMARY and failed and standby["ok"]:
                self.select(STANDBY)
                route = STANDBY
            elif route == STANDBY and (steady or (primary["ok"] and not standby["ok"])):
                self.select(PRIMARY)
                route = PRIMARY
                state["switched_primary"] = now
        if failed and now - state.get("last_repair", 0) >= self.repair_interval:
            state["last_repair"] = now
            try:
                state["repair"] = self.repair(state, bool(standby and standby["ok"]))
            except (OSError, ValueError, KeyError, subprocess.TimeoutExpired, http.client.HTTPException) as exc:
                state["repair"] = "controller-error-" + type(exc).__name__
            log("primary-repair", action=state["repair"])
        if route == PRIMARY and primary["ok"] and steady and service_active(self.standby_unit):
            grace_start = max(state["good_since"], state.get("switched_primary", 0))
            if now - grace_start >= self.drain_grace and connections(self.standby_port) == 0:
                unit_action("stop", self.standby_unit)
        state.update(route=route, time=now, primary=primary, standby=standby,
                     tunnel=service_active(self.standby_unit))
        if route == STANDBY:
            status = "standby" if standby["ok"] else "both-unavailable"
        elif primary["ok"]:
            status = "primary"
        else:
            status = "both-unavailable" if failed else "checking-primary"
        state["status"] = status
        if previous != status:
            log("health-change", status=status, route=route, primary=primary, standby=standby)
        return state

    def run(self):
        os.umask(0o077)
        state_path = self.directory / "state.json"
        with (self.directory / "check.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return
            state = json.loads(state_path.read_text()) if state_path.exists() else {}
            # Counters from before an outage of the supervisor or a clock adjustment are stale.
            now = int(time.time())
            if now - state.get("time", now) not in range(0, 181):
                for key in ("good", "bad", "good_since", "bad_since"):
                    state.pop(key, None)
                state["last_repair"] = min(now, state.get("last_repair", now))
            save(state_path, self.tick(state))


if __name__ == "__main__":
    Supervisor().run()
