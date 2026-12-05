import logging
import threading
import time
from collections import Counter
from contextlib import contextmanager

log = logging.getLogger(__name__)
ARCHIVE_STOP_TIMEOUT = 15
LANES = ('fast', 'slow')


class Interrupted(Exception):
    pass


class BatchComplete(Exception):
    pass


class HistoryConfirmation(Exception):
    pass


class DownloadError(Exception):
    """Only safe, deliberately classified messages may leave the engine."""

    def __init__(self, message, *, retry_after=None, cooldown_scope='shared', auth_reason=None):
        super().__init__(message)
        self.retry_after = retry_after
        self.cooldown_scope = cooldown_scope
        self.auth_reason = auth_reason


class Worker:
    def __init__(self, store, runner=None, *, pool=None):
        self.store, self.runner = store, runner
        self.pool = pool
        self.stop_event = threading.Event()
        self.threads = {}
        self.last_tick = dict.fromkeys(LANES, time.monotonic())
        self.wakeup = {lane: threading.Event() for lane in LANES}
        self.running_lock = threading.Lock()
        self.running = {}
        self.held_users = Counter()
        self.global_holds = 0
        self.archive_lock = threading.Lock()

    def start(self):
        if any(thread.is_alive() for thread in self.threads.values()):
            return
        self.store.recover()
        self.stop_event.clear()
        self.threads = {lane: threading.Thread(target=self.loop, args=(lane,),
                                               name=f'download-queue-{lane}', daemon=True) for lane in LANES}
        for thread in self.threads.values():
            thread.start()

    def stop(self):
        self.stop_event.set()
        self.wake()
        deadline = time.monotonic() + 20
        for thread in self.threads.values():
            thread.join(timeout=max(0, deadline - time.monotonic()))

    def wake(self, lane=None):
        for name in (lane,) if lane else LANES:
            self.wakeup[name].set()

    def lane_health(self):
        now = time.monotonic()
        return {lane: bool((thread := self.threads.get(lane)) and thread.is_alive()
                           and not self.stop_event.is_set() and now - self.last_tick[lane] < 300) for lane in LANES}

    def healthy(self):
        return all(self.lane_health().values())

    def claim_snapshot(self):
        from .store import task_lane

        with self.running_lock:
            running = [task for task, _ in self.running.values()]
            live = set() if self.stop_event.is_set() else {
                lane for lane, thread in self.threads.items() if thread.is_alive()}
            return (live, {task_lane(task) for task in running}, {task['user'] for task in running},
                    bool(self.global_holds), set(self.held_users))

    def interrupted(self, identifier, generation=None, lane=None):
        if lane:
            self.last_tick[lane] = time.monotonic()
        rows = self.store.query('SELECT status,generation FROM tasks WHERE id=?', (identifier,))
        return (self.stop_event.is_set() or not rows or rows[0]['status'] != 'running'
                or generation is not None and rows[0]['generation'] != generation)

    @contextmanager
    def hold_download_claims(self, users=None, *, wait=True):
        users = frozenset(users) if users is not None else None
        with self.running_lock:
            if users is None:
                self.global_holds += 1
            else:
                self.held_users.update(users)
            active = tuple((task, done) for task, done in self.running.values()
                           if users is None or task['user'] in users)
        try:
            if wait and not self.wait_for_tasks(done for _, done in active):
                from .removal import ArchiveBusy
                raise ArchiveBusy()
            yield active
        finally:
            with self.running_lock:
                if users is None:
                    self.global_holds -= 1
                else:
                    self.held_users.subtract(users)
                    self.held_users += Counter()
            self.wake()

    @staticmethod
    def wait_for_tasks(events):
        deadline = time.monotonic() + ARCHIVE_STOP_TIMEOUT
        return all(event.wait(max(0, deadline - time.monotonic())) for event in events)

    def run_one(self, lane=None):
        with self.running_lock:
            if self.stop_event.is_set() or self.global_holds:
                return False
            excluded = set(self.held_users) | {task['user'] for task, _ in self.running.values()}
            task = self.store.claim(lane, exclude_users=excluded, pool=self.pool if lane else None)
            if not task:
                return False
            done = threading.Event()
            running = self.running[task['id']] = (task, done)
        try:
            self._run(task, lane)
        finally:
            with self.running_lock:
                if self.running.get(task['id']) is running:
                    del self.running[task['id']]
                done.set()
            self.wake()
        return True

    def _run(self, task, lane):
        result = error = retry_after = None
        cooldown_scope, deferred, auth_reason = 'shared', None, None
        was_interrupted = False
        try:
            if self.stop_event.is_set():
                raise Interrupted()
            if self.runner is None:
                raise DownloadError('下载引擎尚未接入')
            result = self.runner(task, lambda: self.interrupted(task['id'], task['generation'], lane),
                                 lambda n: self.store.execute("UPDATE tasks SET progress=MAX(progress,?) WHERE id=? AND generation=? AND status='running'", (n, task['id'], task['generation'])))
        except Interrupted:
            was_interrupted = True
        except BatchComplete:
            deferred = 'queued'
        except HistoryConfirmation:
            deferred = 'awaiting_confirmation'
        except DownloadError as exc:
            error, retry_after = str(exc), exc.retry_after
            cooldown_scope, auth_reason = exc.cooldown_scope, exc.auth_reason
        except Exception:
            # Engine exceptions can contain credentials: expose only the exception category.
            log.error('Task failed unexpectedly; task=%s', task['id'])
            error = '内部处理失败，请检查存储目录权限和可用空间'
        while True:
            if lane:
                self.last_tick[lane] = time.monotonic()
            try:
                if deferred:
                    self.store.execute("""UPDATE tasks SET status=?,attempts=MAX(attempts-1,0),next_run=?
                                          WHERE id=? AND status='running' AND generation=?""",
                                       (deferred, time.time() + 1, task['id'], task['generation']))
                elif was_interrupted:
                    # A stopped service resumes this item; a user cancellation stays cancelled.
                    self.store.execute("""UPDATE tasks SET status='queued',attempts=MAX(attempts-1,0),next_run=?
                                          WHERE id=? AND status='running' AND generation=?""", (time.time(), task['id'], task['generation']))
                else:
                    self.store.finish(task, result=result, error=error, retry_after=retry_after,
                                      cooldown_scope=cooldown_scope, pool=self.pool, auth_reason=auth_reason)
                break
            except Exception:
                log.error('Task state could not be saved; task=%s; retrying', task['id'])
                if self.stop_event.wait(1):
                    break

    def loop(self, lane):
        wakeup = self.wakeup[lane]
        while not self.stop_event.is_set():
            wakeup.clear()
            try:
                self.last_tick[lane] = time.monotonic()
                if lane == 'slow':
                    self.store.schedule(pool=self.pool)
                if self.run_one(lane):
                    continue
            except Exception:
                log.error('Queue temporarily unavailable; retrying in one second')
            if not self.stop_event.is_set():
                wakeup.wait(1)
