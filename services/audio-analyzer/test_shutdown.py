"""A stop (OS signal or the Redis control `stop`) shuts the analyzer down the way the CLAP analyzer does:
it takes nothing new, answers the track running here if the grace allows, hands the unfinished track's claim
back to the queue and exits 0. The worker is driven with the feed-loop fakes; the signal wiring and the clean
exit are driven in subprocesses that send the real signals (no Redis is touched by this file)."""
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time

import pytest

import analyzer
from test_feed_loop import FEATURES, FakeRedis, make_worker

HERE = os.path.dirname(os.path.abspath(__file__))
# analyzer.py imports gpu_switch, which ships beside the CLAP analyzer.
SEARCH_PATHS = [HERE, os.path.join(HERE, "..", "audio-analyzer-clap")]

# The tests run analyzer.py where psycopg2 is absent, as conftest.py stubs it in-process; the subprocess drivers
# need a connect() that answers the startup calls, so this stub returns a no-op connection.
PSYCOPG2_STUB = """
import sys, types
_extras = types.ModuleType("psycopg2.extras")
_extras.RealDictCursor = dict
_psycopg2 = types.ModuleType("psycopg2")
_psycopg2.extras = _extras
_psycopg2.connect = lambda *a, **k: types.SimpleNamespace(
    set_client_encoding=lambda *a: None, close=lambda: None,
    cursor=lambda *a, **k: None, commit=lambda: None, rollback=lambda: None)
sys.modules["psycopg2"] = _psycopg2
sys.modules["psycopg2.extras"] = _extras
"""

# main() builds the worker and installs the handlers on it; the stub says what a stop reached it.
WIRING_DRIVER = PSYCOPG2_STUB + """
import threading
import analyzer

class StubWorker:
    def __init__(self):
        self.stopped = threading.Event()

    def request_stop(self, reason):
        print(f"request_stop: {reason}", flush=True)
        self.stopped.set()

    def start(self):
        print("ready", flush=True)
        self.stopped.wait(30)

worker = StubWorker()
analyzer.AnalysisWorker = lambda: worker
analyzer.main()
print("main returned", flush=True)
"""

# The real worker with no server to talk to: a stop on an idle analyzer must still reach the clean exit.
IDLE_DRIVER = PSYCOPG2_STUB + """
import analyzer
analyzer.main()
print("main returned", flush=True)
"""

# The real worker with a real track running when the signal arrives: the track finishes, is answered,
# and the process exits 0 with nothing new taken.
MIDFLIGHT_DRIVER = PSYCOPG2_STUB + """
import threading, time
import analyzer
import test_feed_loop

release = threading.Event()

def run(args):
    print("ready", flush=True)
    release.wait(30)
    return args[0], args[1], dict(test_feed_loop.FEATURES)

class Shim:
    def setattr(self, obj, name, value):
        setattr(obj, name, value)

jobs = [{"trackId": f"t{i}", "filePath": f"/m/{i}", "jobId": f"t{i}-1-r0"} for i in range(2)]
w = test_feed_loop.make_worker(jobs, 1, Shim(), run)
w.db.connect = w.db.close = lambda: None
w._check_control_signals = w._apply_pending_resize = lambda: None
w._is_gate_closed = lambda: False
w._start_musicnn_server = lambda: None
w.is_paused, w.pubsub, w._restarting, w.consecutive_errors = False, None, False, 0
w._last_work_time = time.time()

def watch():
    while w._stop_at is None:
        time.sleep(0.05)
    release.set()  # the stop arrived: let the track finish so it is answered within the grace

threading.Thread(target=watch, daemon=True).start()

analyzer.AnalysisWorker = lambda: w
analyzer.main()
published = [f"{e['trackId']}:{e['status']}" for e in w.redis.published]
print(f"published={published} queued={len(w.redis.queue)}", flush=True)
print("main returned", flush=True)
"""


def _run_driver(tmp_path, script, sig, wait_for, extra_env=None):
    """Run a driver script, wait for its ready line, send it the signal, and hand back what happened."""
    driver = tmp_path / "driver.py"
    driver.write_text(script)
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(SEARCH_PATHS), **(extra_env or {}))
    proc = subprocess.Popen([sys.executable, str(driver)], cwd=HERE, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines, sink = [], queue.Queue()

    def pump():
        for line in proc.stdout:
            sink.put(line)
        sink.put(None)

    threading.Thread(target=pump, daemon=True).start()

    def next_line(what):
        try:
            line = sink.get(timeout=30)
        except queue.Empty:
            proc.kill()
            pytest.fail(f"the driver hung before {what!r}:\n{''.join(lines)}")
        if line is None:
            pytest.fail(f"the driver died before {what!r}:\n{''.join(lines)}")
        lines.append(line)
        return line

    while wait_for not in next_line(wait_for):
        pass
    proc.send_signal(sig)
    # The rest of the output comes through the pump; reading the pipe twice would race it.
    end = time.time() + 30
    while time.time() < end:
        try:
            line = sink.get(timeout=1)
        except queue.Empty:
            continue
        if line is None:
            break
        lines.append(line)
    else:
        proc.kill()
        pytest.fail(f"the driver kept running after signal {sig}:\n{''.join(lines)}")
    return proc.wait(timeout=10), "".join(lines)


def stopping_worker(jobs, workers, monkeypatch, run):
    """A feed-loop worker wired to run its whole loop, like the gpu-switch test in test_feed_loop does."""
    w = make_worker(jobs, workers, monkeypatch, run)
    w.db.connect = w.db.close = lambda: None
    w._check_control_signals = w._apply_pending_resize = lambda: None
    w._is_gate_closed = lambda: False
    w._start_musicnn_server = lambda: None
    w.is_paused, w.pubsub, w._restarting, w.consecutive_errors = False, None, False, 0
    w._last_work_time = time.time()
    monkeypatch.setattr(analyzer.gpu_switch, "restart_needed", lambda switch: False)
    return w


@pytest.mark.parametrize("sig,signum", [(signal.SIGTERM, 15), (signal.SIGINT, 2)])
def test_main_turns_an_os_stop_signal_into_a_graceful_stop(tmp_path, sig, signum):
    code, out = _run_driver(tmp_path, WIRING_DRIVER, sig, "ready")
    assert code == 0, "the process did not exit 0 on the stop signal"
    assert f"request_stop: signal {signum}" in out
    assert "main returned" in out


@pytest.mark.parametrize("sig,signum", [(signal.SIGTERM, 15), (signal.SIGINT, 2)])
def test_an_idle_analyzer_exits_0_on_an_os_stop_signal(tmp_path, sig, signum):
    env = {"REDIS_URL": "redis://127.0.0.1:1", "DATABASE_URL": "postgresql://stub/stub"}
    code, out = _run_driver(tmp_path, IDLE_DRIVER, sig, "Starting Audio Analysis Worker", extra_env=env)
    assert code == 0, f"an idle analyzer did not exit 0 on signal {signum}:\n{out}"
    assert "Audio analysis STOPPING" in out
    assert "Worker stopped" in out


def test_a_stop_during_an_analysis_finishes_the_track_and_exits_0(tmp_path):
    code, out = _run_driver(tmp_path, MIDFLIGHT_DRIVER, signal.SIGTERM, "ready")
    assert code == 0, f"a mid-analysis stop did not exit 0:\n{out}"
    assert "published=['t0:complete'] queued=1" in out, (
        "the running track was not answered, or the waiting one was taken after the stop")


def _never_called(args):
    raise AssertionError(f"the worker started an analysis after the stop: {args}")


class IdleBlockedRedis(FakeRedis):
    """`blmove` behaves like the real Redis server on an empty queue: it holds the call for its whole
    timeout unless a job arrives (none is pushed here) and then returns nil. The only way out before the
    timeout is the client not making the call again."""

    def __init__(self, jobs):
        super().__init__(jobs)
        self.entered = threading.Event()  # set while a wait is being held
        self.closed = threading.Event()  # the test sets it to let a held call finish

    def blmove(self, src, dst, timeout, wherefrom, whereto):
        self.entered.set()
        end = time.monotonic() + timeout
        while time.monotonic() < end and not self.closed.is_set():
            time.sleep(0.05)
        return None


def test_a_stop_ends_the_idle_wait_well_inside_the_stop_window(monkeypatch):
    """docker-compose gives the analyzer a 30 s BRPOP_TIMEOUT while Docker's stop window is 10 s, so a
    blocking wait that only ends on its timeout can outlast the window and be SIGKILLed (ticket 157).
    A stop requested during the idle wait must end it at the next slice boundary, not after the wait."""
    monkeypatch.setattr(analyzer, "BRPOP_TIMEOUT", 30)
    jobs = [{"trackId": "t0", "filePath": "/m/t0", "jobId": "t0-1-r0"}]
    w = stopping_worker(jobs, 1, monkeypatch, _never_called)
    w.redis = IdleBlockedRedis(jobs)
    loop = threading.Thread(target=w.start, daemon=True)
    loop.start()
    assert w.redis.entered.wait(5), "the worker never reached its blocking wait"
    w.request_stop("test")
    try:
        loop.join(5)
        assert not loop.is_alive(), (
            "the idle wait outlived the stop: with BRPOP_TIMEOUT 30 against a 10 s stop window the "
            "worker must exit within a slice of the signal")
    finally:
        w.redis.closed.set()
        loop.join(10)
    assert [json.loads(x)["trackId"] for x in w.redis.queue] == ["t0"], "the stopping worker took a job"
    assert w.redis.published == []


def test_a_stop_ends_the_error_backoff_instead_of_sitting_it_out(monkeypatch):
    """The error path sleeps the whole BRPOP_TIMEOUT before retrying (30 s in compose): a stop during
    that sleep must end it, or a signal after a worker error waits out the backoff past the stop window."""
    monkeypatch.setattr(analyzer, "BRPOP_TIMEOUT", 30)
    jobs = [{"trackId": "t0", "filePath": "/m/t0", "jobId": "t0-1-r0"}]
    w = stopping_worker(jobs, 1, monkeypatch, _never_called)
    failed = threading.Event()
    real_fill = w._fill

    def fill():
        if not failed.is_set():
            failed.set()
            raise ConnectionError("redis hiccup")
        return real_fill()

    w._fill = fill
    loop = threading.Thread(target=w.start, daemon=True)
    loop.start()
    assert failed.wait(5), "the worker never hit the error path"
    time.sleep(0.2)  # into the backoff sleep
    w.request_stop("test")
    loop.join(5)
    assert not loop.is_alive(), (
        "the error backoff outlived the stop: the sleep must end when a stop arrives, not run out its "
        "full BRPOP_TIMEOUT")
    assert w.redis.published == []


def test_a_stop_while_idle_exits_without_taking_anything(monkeypatch):
    jobs = [{"trackId": f"t{i}", "filePath": f"/m/{i}", "jobId": f"t{i}-1-r0"} for i in range(2)]
    w = stopping_worker(jobs, 1, monkeypatch, _never_called)
    w.request_stop("test")
    w.start()  # returns on the first pass; it hangs unless the stop is taken
    assert [json.loads(x)["trackId"] for x in w.redis.queue] == ["t0", "t1"], "a stopping worker took a job"
    assert w.redis.published == []
    assert analyzer.ALIVE_PREFIX + w.instance not in w.redis.values, "a stopped process kept its alive key"


def test_a_stop_finishes_the_running_track_and_takes_nothing_new(monkeypatch):
    running, release = threading.Event(), threading.Event()

    def run(args):
        running.set()
        release.wait(10)
        return args[0], args[1], dict(FEATURES)

    jobs = [{"trackId": f"t{i}", "filePath": f"/m/{i}", "jobId": f"t{i}-1-r0"} for i in range(4)]
    w = stopping_worker(jobs, 1, monkeypatch, run)
    loop = threading.Thread(target=w.start)
    loop.start()
    assert running.wait(5), "the track never started"
    w.request_stop("test")
    time.sleep(0.4)  # a few loop passes must take nothing new while the track finishes
    release.set()
    loop.join(10)
    assert not loop.is_alive(), "the worker kept running after the stop"
    assert [(e["trackId"], e["status"]) for e in w.redis.published] == [("t0", "complete")]
    assert len(w.redis.queue) == 3, "it took new tracks after the stop"
    assert w.redis.lists[w.processing_key] == [], "the answered job stayed on the processing list"


def test_a_stop_past_the_grace_hands_the_claim_back_retryable(monkeypatch):
    running, release = threading.Event(), threading.Event()

    def run(args):
        running.set()
        release.wait(30)  # outlives the grace; released only when the test ends
        return args[0], args[1], dict(FEATURES)

    jobs = [{"trackId": "t0", "filePath": "/m/t0", "jobId": "t0-2-r1"}]
    monkeypatch.setattr(analyzer, "SHUTDOWN_GRACE_S", 0.2)
    w = stopping_worker(jobs, 1, monkeypatch, run)
    loop = threading.Thread(target=w.start)
    loop.start()
    assert running.wait(5)
    w.request_stop("test")
    loop.join(10)
    release.set()
    assert not loop.is_alive(), "the worker outlived the stop grace"

    entry = json.dumps({"trackId": "t0", "filePath": "/m/t0", "jobId": "t0-2-r1"})
    assert w.redis.queue == [entry], "the unfinished track's queue entry did not go back unchanged"
    assert w.redis.lists[w.processing_key] == [], "the handed-back entry stayed on the processing list"
    assert w.redis.published == [], "a stopped-off track reported a result or a failure"
    assert analyzer.ALIVE_PREFIX + w.instance not in w.redis.values

    # The handed-back entry is retried at once: this is what the next taker parses off the queue, and
    # its claim still passes the claim check, so nothing waits on the server's lease. (This worker is
    # stopping and takes nothing itself.)
    entry_bytes = w.redis.queue[0]
    job = json.loads(entry_bytes)
    job['_entry'] = entry_bytes
    assert job["jobId"] == "t0-2-r1"
    assert w._current_claims([job]) == [job], "the handed-back claim no longer passes the claim check"


def test_the_control_stop_shuts_down_the_same_way(monkeypatch):
    class OneMessage:
        def __init__(self, data):
            self.data = data

        def get_message(self, **_kw):
            data, self.data = self.data, None
            return {"type": "message", "data": data} if data is not None else None

        def close(self):
            pass

    jobs = [{"trackId": f"t{i}", "filePath": f"/m/{i}", "jobId": f"t{i}-1-r0"} for i in range(2)]
    w = stopping_worker(jobs, 1, monkeypatch, _never_called)
    w._check_control_signals = analyzer.AnalysisWorker._check_control_signals.__get__(w)  # not stubbed away
    w.pubsub = OneMessage("stop")
    w.start()  # the loop returns only if the control stop shuts the worker down
    assert w._stop_at is not None, "the control stop did not start the graceful stop"
    assert [json.loads(x)["trackId"] for x in w.redis.queue] == ["t0", "t1"]
    assert w.redis.published == []


def test_a_stopping_worker_takes_no_new_jobs(monkeypatch):
    jobs = [{"trackId": f"t{i}", "filePath": f"/m/{i}", "jobId": f"t{i}-1-r0"} for i in range(2)]
    w = stopping_worker(jobs, 2, monkeypatch, _never_called)
    w.request_stop("test")
    assert w._take_jobs(2, block=False) == []
    assert w._take_jobs(2, block=True) == []  # would block on blmove if the stop did not reach taking
    assert len(w.redis.queue) == 2
