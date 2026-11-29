import errno
import os
import re
import stat
import time
from contextlib import ExitStack

from .library import KINDS, MEDIA_NAME, META_NAME, TWEET_ID

HANDLE_FOLDER = re.compile(r'[A-Za-z0-9_]{1,15}')


class ArchiveBusy(Exception):
    pass


def reparse(info):
    return (stat.S_ISLNK(info.st_mode) or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def path_key(path):
    return os.path.normcase(os.path.normpath(path))


def download_path(store, relative):
    # The DB also contains readonly legacy paths. Never interpret them as download paths.
    if relative.startswith('@legacy/') or '\\' in relative or ':' in relative or '\0' in relative:
        return None
    parts = relative.split('/')
    if any(part in ('', '.', '..') or part.endswith(('.', ' ')) for part in parts):
        return None
    path = store.downloads.joinpath(*parts)
    if store.legacy and path.is_relative_to(store.legacy):
        return None
    return path


def unlink_download(store, relative):
    path = download_path(store, relative)
    if path is None:
        return 0
    parts = relative.split('/')
    try:
        if os.unlink in os.supports_dir_fd:
            # Anchor each parent without following links, even if it changes during cleanup.
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            fd = os.open(store.downloads, flags)
            try:
                for part in parts[:-1]:
                    child = os.open(part, flags, dir_fd=fd)
                    os.close(fd)
                    fd = child
                info = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
                if stat.S_ISREG(info.st_mode):
                    os.unlink(parts[-1], dir_fd=fd)
                    return 1
                return -1
            finally:
                os.close(fd)
        else:
            for candidate in (store.downloads, *reversed(path.parents[:len(parts) - 1]), path):
                if reparse(candidate.lstat()):
                    return -1
            if stat.S_ISREG(path.lstat().st_mode):
                path.unlink()
                return 1
            return -1
    except FileNotFoundError:
        return 0
    except (OSError, ValueError):
        # Other files may still be removable. No raw filesystem error leaves this route.
        return -1


def folder_files(store, user, post_ids, aliases=None):
    folder = download_path(store, user)
    if folder is None:
        return
    try:
        if reparse(store.downloads.lstat()):
            return
        if reparse(folder.lstat()):
            if aliases is not None:
                aliases.add(path_key(user))
            return
        with os.scandir(folder) as entries:
            for entry in entries:
                if aliases is not None and entry.is_symlink():
                    aliases.add(path_key(user + '/' + entry.name))
                match = META_NAME.fullmatch(entry.name)
                if not match and os.path.splitext(entry.name)[1].lower() in KINDS:
                    match = MEDIA_NAME.fullmatch(entry.name)
                if match and match[1] in post_ids:
                    yield user + '/' + entry.name
    except (FileNotFoundError, NotADirectoryError):
        return


def controlled_files(store, post_ids):
    managed, aliases, complete = set(), set(), True
    if not post_ids:
        return managed, aliases, complete
    try:
        if reparse(store.downloads.lstat()):
            return managed, aliases, False
        with os.scandir(store.downloads) as entries:
            for entry in entries:
                if not HANDLE_FOLDER.fullmatch(entry.name):
                    continue
                try:
                    managed.update(folder_files(store, entry.name, post_ids, aliases))
                except OSError:
                    complete = False
    except FileNotFoundError:
        pass
    except OSError:
        complete = False
    return managed, aliases, complete


def retained_paths(store, db, selected, value, aliases):
    for row in db.execute('SELECT path FROM media WHERE post_id NOT IN (' + selected + ')', (value,)):
        path = row['path']
        if path.startswith('@legacy/'):
            continue
        key = path_key(path)
        yield key
        parent, _, _ = key.partition(os.sep)
        # Direct archive paths need no extra I/O. Resolve links and nonstandard paths as well.
        if (key in aliases or parent in aliases or key.count(os.sep) != 1 or
                not HANDLE_FOLDER.fullmatch(parent) or '..' in path.split('/')):
            try:
                real = (store.downloads / path).resolve(strict=True)
            except (FileNotFoundError, NotADirectoryError):
                continue
            if real.is_relative_to(store.downloads):
                yield path_key(real.relative_to(store.downloads))


def delete_archive(store, worker, *, identifier=None, user=None, delete_files=False, media_assets=None):
    if identifier is not None and not TWEET_ID.fullmatch(identifier):
        raise ValueError('帖子编号需要 1 至 25 位数字')
    if identifier is None and (not user or not HANDLE_FOLDER.fullmatch(user)):
        raise ValueError('请输入有效的 X 博主账号')
    condition, value = ('id=?', identifier) if identifier is not None else ('user=?', user)
    selected = 'SELECT id FROM posts WHERE ' + condition
    # Reserve every alias before opening either lane to unrelated bloggers again.
    with worker.archive_lock, ExitStack() as held:
        with worker.hold_download_claims(wait=False) as active:
            with store.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                if identifier is not None:
                    owner = db.execute('SELECT user FROM posts WHERE id=?', (identifier,)).fetchone()
                else:
                    owner = db.execute('SELECT user FROM bloggers WHERE user=?', (user,)).fetchone()
                if not owner:
                    return None
                owner = owner['user']
                post_ids = {row['id'] for row in db.execute(selected, (value,))}
                paths = {row['path'] for row in db.execute('SELECT path FROM media WHERE post_id IN (' + selected + ')', (value,))}
                complete = True
                if delete_files:
                    discovered, _, complete = controlled_files(store, post_ids)
                    paths.update(discovered)
                users = {owner.casefold()} | {path.split('/')[0].casefold() for path in paths if download_path(store, path)}
                waiting = []
                for task, finished in active:
                    matches = task['user'] in users or task['post_id'] in post_ids
                    if not matches:
                        try:
                            matches = next(folder_files(store, task['user'], post_ids), None) is not None
                        except OSError:
                            matches = True
                    if matches and not finished.is_set():
                        users.add(task['user'])
                        waiting.append(finished)
                        cancel_running(db, 'id=?', (task['id'],))
                # A queued copy of the same post may use an older handle than the archive.
                users.update(row['user'] for row in db.execute('SELECT DISTINCT user FROM tasks WHERE post_id IN (' + selected + ')', (value,)))
                cancel_running(db, 'post_id IN (' + selected + ') OR user=?', (value, owner))
                held.enter_context(worker.hold_download_claims(users if complete else None, wait=False))
        if not worker.wait_for_tasks(waiting):
            raise ArchiveBusy()
        return remove_archive(store, identifier, user, delete_files, owner, condition, value, selected, media_assets)


def cancel_running(db, scope, args):
    # Advance the generation before the engine's final indexing transaction can run.
    db.execute(f"""UPDATE tasks SET status='cancelled',finished=?,generation=generation+1
                   WHERE status='running' AND ({scope})""", (time.time(), *args))


def remove_archive(store, identifier, user, delete_files, owner, condition, value, selected, media_assets=None):
    managed, complete = {}, True
    with store.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        task_scope = 'post_id IN (' + selected + ') OR (user=?' + (' AND post_id IS NULL' if identifier else '') + ')'
        db.execute(f"""UPDATE tasks SET status='cancelled',finished=?,generation=generation+1
                       WHERE ({task_scope}) AND status IN ('queued','retry','awaiting_confirmation')""",
                   (time.time(), value, owner))
        media = db.execute('SELECT id,path FROM media WHERE post_id IN (' + selected + ')', (value,)).fetchall()
        paths = [row['path'] for row in media]
        if delete_files:
            post_ids = {r['id'] for r in db.execute(selected, (value,))}
            candidates, aliases, complete = controlled_files(store, post_ids)
            candidates.update(path for path in paths if download_path(store, path) is not None)
            # A path can be recorded against a different post than its filename suggests.
            if candidates:
                try:
                    retained = set(retained_paths(store, db, selected, value, aliases))
                except (OSError, RuntimeError, ValueError):
                    complete = False
                else:
                    managed = {path_key(path): path for path in candidates if path_key(path) not in retained}
        if user is not None:
            db.execute('DELETE FROM subscriptions WHERE user=?', (user,))
        db.execute('DELETE FROM shares WHERE post_id IN (' + selected + ')', (value,))
        db.execute('DELETE FROM media WHERE post_id IN (' + selected + ')', (value,))
        deleted_posts = db.execute('DELETE FROM posts WHERE ' + condition, (value,)).rowcount
        if user is not None:
            db.execute('DELETE FROM bloggers WHERE user=?', (user,))
    # Commit before touching files so a database rollback leaves the archive intact.
    if media_assets is not None:
        media_assets.purge_media_thumbs(row['id'] for row in media)
    deleted_files = failed_files = 0
    for path in managed.values():
        outcome = unlink_download(store, path)
        deleted_files += outcome > 0
        failed_files += outcome < 0
    if user is not None and delete_files and (folder := download_path(store, user)) is not None:
        try:
            if not reparse(store.downloads.lstat()) and not reparse(folder.lstat()):
                folder.rmdir()
        except OSError as exc:
            if exc.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ENOTEMPTY, errno.EEXIST):
                complete = False
    result = {'ok': True, 'deleted_files': deleted_files, 'legacy_preserved': sum(p.startswith('@legacy/') for p in paths),
              'cleanup_complete': complete and not failed_files, 'failed_files': failed_files}
    if user is not None:
        result['deleted_posts'] = deleted_posts
    return result
