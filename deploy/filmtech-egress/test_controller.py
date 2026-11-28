import unittest
from unittest.mock import Mock, patch

import controller as c


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.monitor = c.Supervisor()
        self.monitor.router = lambda: {"now": self.route}
        self.monitor.select = lambda name: setattr(self, "route", name)
        self.monitor.standby = Mock(side_effect=lambda: {"ok": self.backup_ok})
        self.monitor.repair = Mock(return_value="probe-primary")
        self.state = {}
        self.route = c.PRIMARY
        self.backup_ok = True

    def tick(self, when, primary_ok, streams=0):
        with patch.object(c.time, "time", return_value=when), \
             patch.object(c, "probe", return_value={"ok": primary_ok}), \
             patch.object(c, "service_active", return_value=True), \
             patch.object(c, "connections", return_value=streams), \
             patch.object(c, "unit_action") as action, patch.object(c, "log"):
            self.monitor.tick(self.state)
            return action

    def test_fault_recovery_and_standby_drain(self):
        self.tick(1000, False)
        self.monitor.standby.assert_not_called()
        self.tick(1030, False)
        self.assertEqual(c.STANDBY, self.route)
        self.monitor.repair.assert_called_once()
        self.tick(1060, True)
        self.tick(1090, True)
        self.assertEqual(c.STANDBY, self.route)
        self.tick(1120, True)
        self.assertEqual(c.PRIMARY, self.route)
        self.tick(1150, True).assert_not_called()
        self.tick(1181, True, streams=1).assert_not_called()
        self.tick(1210, True).assert_called_once_with("stop", self.monitor.standby_unit)

    def test_dead_standby_and_primary_repair_cooldown(self):
        self.backup_ok = False
        for when in (1000, 1001, 1030, 1080, 1300):
            self.tick(when, False)
        self.assertEqual("both-unavailable", self.state["status"])
        self.assertEqual(c.PRIMARY, self.route)
        self.monitor.repair.assert_called_once()
        self.tick(1330, False)
        self.assertEqual(2, self.monitor.repair.call_count)

    def test_flapping_primary_and_loss_of_active_backup(self):
        self.route = c.STANDBY
        for when, ok in ((1000, True), (1030, False), (1060, True), (1090, True)):
            self.tick(when, ok)
        self.assertEqual(c.STANDBY, self.route)
        self.backup_ok = False
        self.tick(1095, True)
        self.assertEqual(c.PRIMARY, self.route)


class PrimaryRepairTests(unittest.TestCase):
    def test_node_rejected_or_verified(self):
        for valid in (False, True):
            with self.subTest(valid=valid):
                monitor = c.Supervisor()
                selected = ["original"]
                def main_api(path, method="GET", data=None):
                    if method == "PUT":
                        selected.append(data["name"])
                        return {}
                    if "/delay?" in path:
                        return {"delay": 240}
                    if path == "/proxies/US":
                        return {"now": selected[-1], "all": ["original", "peer"]}
                    if path in ("/proxies/Final", "/proxies/OpenAI"):
                        return {"now": "Proxies"}
                    if path == "/proxies/Proxies":
                        return {"now": "US"}
                    return {}
                monitor.main_api = main_api
                with patch.object(c, "service_active", return_value=True), \
                     patch.object(c, "listening", return_value=True), \
                     patch.object(c, "probe", side_effect=[{"ok": False, "content": "000"}, {"ok": valid}]):
                    action = monitor.repair({}, False)
                self.assertEqual(selected, ["original", "peer"] if valid else ["original", "peer", "original"])
                self.assertEqual(action, "selected-verified-us-peer" if valid else "await-primary")

    def test_shared_http_service_failure_preserves_node(self):
        monitor = c.Supervisor()
        monitor.main_api = Mock(return_value={})
        with patch.object(c, "service_active", return_value=True), \
             patch.object(c, "probe", return_value={"ok": False, "content": "204", "model": "503"}):
            self.assertEqual(monitor.repair({}, False), "await-upstream-response")
        monitor.main_api.assert_called_once_with("/cache/dns/flush", "POST")

    def test_dead_primary_listener_with_standby_and_valid_config(self):
        monitor = c.Supervisor()
        state = {}
        with patch.object(c, "service_active", return_value=True), patch.object(c, "listening", return_value=False), \
             patch.object(c.subprocess, "run", return_value=Mock(returncode=0)), patch.object(c, "unit_action") as action:
            self.assertEqual(monitor.repair(state, True), "restart-primary-listener")
            self.assertEqual(monitor.repair(state, True), "waiting-primary-listener")
        action.assert_called_once_with("try-restart", monitor.main_unit)


if __name__ == "__main__":
    unittest.main()
