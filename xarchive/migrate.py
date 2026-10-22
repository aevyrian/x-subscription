"""Import legacy media and subscriptions without modifying their source."""
import argparse
import json
import os
import re
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

from .library import KINDS, index_folder
from .store import Store, SCHEDULES, next_update, target


def import_legacy(store, media, subscriptions=None, history=None, favorites=None):
    media = Path(media).resolve()
    if not media.is_dir() or media == store.downloads:
        raise ValueError('旧媒体目录不可用或与新目录相同')
    counts = {'linked_files':0, 'copied_files':0, 'posts':0, 'media':0, 'subscriptions':0, 'invalid_subscriptions':0}
    for source_folder in sorted(media.iterdir()):
        if not source_folder.is_dir() or source_folder.is_symlink():
            continue
        try:
            user = target(source_folder.name)['user']
        except ValueError:
            continue
        destination = store.downloads / user
        destination.mkdir(exist_ok=True)
        # Preserve sidecars too; only tweet metadata filenames need normalization.
        for source in source_folder.rglob('*'):
            if not source.is_file() or source.is_symlink() or not source.resolve().is_relative_to(media):
                continue
            relative = source.relative_to(source_folder)
            name = relative
            if len(relative.parts) == 1 and source.suffix == '.json':
                try:
                    identifier = str(json.loads(source.read_text(encoding='utf-8'))['tweet_id'])
                    if not re.fullmatch(r'\d{1,25}',identifier):
                        continue
                    name = Path(identifier + '.json')
                except (ValueError, KeyError, TypeError, OSError):
                    continue
            path = destination / name
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists():
                if source.suffix.lower() != '.json' and path.stat().st_size != source.stat().st_size:
                    raise ValueError('迁移目标存在不同内容的同名文件：'+str(path))
                continue
            if source.suffix.lower() in KINDS:
                try:
                    os.link(source, path)
                    counts['linked_files'] += 1
                    continue
                except OSError:
                    pass
            shutil.copy2(source, path)
            counts['copied_files'] += 1
        posts, files = index_folder(store, user)
        counts['posts'] += posts
        counts['media'] += files
    if subscriptions:
        raw = json.loads(Path(subscriptions).read_text(encoding='utf-8'))
        rows = raw.get('subs',[]) if isinstance(raw,dict) else raw
        with store.connect() as db:
            for row in rows:
                try:
                    user = target(row.get('url') or row.get('user'))['user']
                    schedule = row.get('frequency', 'monthly')
                    if schedule not in SCHEDULES:
                        raise ValueError('旧订阅频率无法映射')
                except (ValueError, AttributeError):
                    counts['invalid_subscriptions'] += 1
                    continue
                store.add_blogger(user, db)
                db.execute('''INSERT INTO subscriptions(user,enabled,limit_count,schedule,next_run)
                              VALUES (?,?,0,?,?) ON CONFLICT(user) DO NOTHING''',
                           (user, bool(row.get('enabled',True)) and schedule != 'once', schedule, next_update(schedule)))
                counts['subscriptions'] += 1
    if favorites and Path(favorites).is_file():
        raw = json.loads(Path(favorites).read_text(encoding='utf-8'))
        users = raw.get('users',[]) if isinstance(raw,dict) else raw
        for value in users:
            try:
                user = target(value)['user']
            except ValueError:
                continue
            store.execute('UPDATE bloggers SET featured=1 WHERE user=?', (user,))
    if history and Path(history).is_file():
        with closing(sqlite3.connect(history)) as source, closing(sqlite3.connect(store.config / 'gallery-history.sqlite3')) as destination, destination:
            destination.execute('CREATE TABLE IF NOT EXISTS archive (entry TEXT PRIMARY KEY) WITHOUT ROWID')
            destination.executemany('INSERT OR IGNORE INTO archive VALUES (?)', source.execute('SELECT entry FROM archive'))
    with store.connect() as db:
        assert db.execute('PRAGMA foreign_key_check').fetchall() == []
    counts['totals'] = {t:store.query(f'SELECT count(*) n FROM {t}')[0]['n'] for t in ('posts','media','bloggers','subscriptions')}
    return counts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--data',required=True)
    parser.add_argument('--media',required=True)
    parser.add_argument('--subscriptions')
    parser.add_argument('--history')
    parser.add_argument('--favorites')
    args = parser.parse_args()
    print(json.dumps(import_legacy(Store(args.data),args.media,args.subscriptions,args.history,args.favorites),ensure_ascii=False))


if __name__ == '__main__':
    main()
