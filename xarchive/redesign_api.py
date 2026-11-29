from typing import Annotated, Literal

from fastapi import Depends, HTTPException, Path, Query, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from . import profile_ledger as profiles
from .store import public_task, target
from .video_feed import list_video_feed


class _Body(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class _Backfill(_Body):
    channel: Literal['posts', 'media', 'replies'] = 'posts'


class _CollectionName(_Body):
    name: str = Field(min_length=1, max_length=100)


class _CollectionPosts(_Body):
    add_ids: list[str | int] = Field(default_factory=list, max_length=1000)
    remove_ids: list[str | int] = Field(default_factory=list, max_length=1000)


class _Snapshot(_Body):
    snapshot_id: str = Field(min_length=1, max_length=128)
    template_version: str = Field(default='v1', max_length=60)


class _Export(_Snapshot):
    format: str = Field(default='markdown', max_length=20)
    idempotency_key: str = Field(default='', max_length=256)


class _AnalysisPrepare(_Snapshot):
    connection_id: str = Field(min_length=1, max_length=128)


class _AnalysisRun(_Body):
    snapshot_id: str = Field(min_length=1, max_length=128)
    connection_id: str = Field(min_length=1, max_length=128)
    confirm_token: str = Field(min_length=1, max_length=256)
    idempotency_key: str = Field(default='', max_length=256)


CollectionId = Annotated[int, Path(ge=1, le=2**63-1)]
CollectionFilter = Annotated[int | None, Query(ge=1, le=2**63-1)]


class _ExportDownload(Response):
    def __init__(self, manager, export_id, volume):
        super().__init__()
        self.manager, self.export_id, self.volume = manager, export_id, volume

    async def __call__(self, scope, receive, send):
        # Hold the lease until the last chunk, including servers offering pathsend.
        scope = {**scope, 'extensions': {k: v for k, v in scope.get('extensions', {}).items()
                                        if k != 'http.response.pathsend'}}
        lease = self.manager.open_download(self.export_id, self.volume)
        path = await run_in_threadpool(lease.__enter__)
        try:
            media_type = {'.zip': 'application/zip', '.json': 'application/json',
                          '.jsonl': 'application/x-ndjson'}.get(path.suffix, 'text/plain')
            response = FileResponse(path, filename=path.name, media_type=media_type,
                                    headers={'Cache-Control': 'no-store'})
            await response(scope, receive, send)
        finally:
            lease.__exit__(None, None, None)


def register_redesign_routes(app, store, worker, exports, analysis, admin):
    auth = [Depends(admin)]

    @app.get('/api/v1/bloggers/{user}/coverage', dependencies=auth)
    def blogger_coverage(user: str):
        user = target(user)['user']
        with store.connect() as db:
            db.execute('BEGIN')
            if not db.execute('SELECT 1 FROM bloggers WHERE user=?', (user,)).fetchone():
                raise HTTPException(404, '博主不存在')
            return {'user': user, **profiles.get_blogger_profile_extra(db, user)}

    @app.post('/api/v1/bloggers/{user}/backfill', dependencies=auth)
    def backfill_blogger(user: str, body: _Backfill | None = None):
        task, duplicate = store.backfill_blogger(user, body.channel if body else 'posts')
        worker.wake('slow')
        return {'task': public_task(task), 'duplicate': duplicate, 'archive_path': '/?user=' + task['user']}

    @app.get('/api/v1/collections', dependencies=auth)
    def collections():
        with store.connect() as db:
            return {'items': profiles.list_collections(db)}

    @app.post('/api/v1/collections', dependencies=auth)
    def create_collection(body: _CollectionName):
        with store.connect() as db:
            return profiles.create_collection(db, body.name)

    @app.patch('/api/v1/collections/{collection_id}', dependencies=auth)
    def rename_collection(collection_id: CollectionId, body: _CollectionName):
        with store.connect() as db:
            result = profiles.rename_collection(db, collection_id, body.name)
            if result is None:
                raise HTTPException(404, '合集不存在')
            return result

    @app.delete('/api/v1/collections/{collection_id}', dependencies=auth)
    def delete_collection(collection_id: CollectionId):
        with store.connect() as db:
            if not profiles.delete_collection(db, collection_id):
                raise HTTPException(404, '合集不存在')
            return {'ok': True}

    @app.put('/api/v1/collections/{collection_id}/posts', dependencies=auth)
    def collection_posts(collection_id: CollectionId, body: _CollectionPosts):
        with store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM collections WHERE id=?', (collection_id,)).fetchone():
                raise HTTPException(404, '合集不存在')
            return profiles.update_collection_posts(db, collection_id, add_ids=body.add_ids, remove_ids=body.remove_ids)

    @app.get('/api/v1/media/feed', dependencies=auth)
    @app.get('/api/v1/media/videos', dependencies=auth)
    def videos(q: str = Query('', max_length=200), user: str = '', favorite: bool = False, tag: str = '',
               tags: str = Query('', max_length=1000), tags_mode: Literal['any', 'all'] = 'any',
               has_note: bool = False, date_from: str = '', date_to: str = '',
               orientation: Literal['', 'landscape', 'portrait', 'square'] = '',
               min_duration: float | None = None, max_duration: float | None = None, min_size: int | None = None,
               collection_id: CollectionFilter = None, order: Literal['timeline', 'oldest', 'random'] = 'timeline',
               seed: str = Query('', max_length=256), cursor: str = Query('', max_length=2048), limit: int = 24):
        return list_video_feed(store, q=q, user=user, favorite=favorite, tag=tag, tags=tags, tags_mode=tags_mode,
                               has_note=has_note, date_from=date_from, date_to=date_to, orientation=orientation,
                               min_duration=min_duration, max_duration=max_duration, min_size=min_size,
                               collection_id=collection_id, order=order, seed=seed, cursor=cursor, limit=limit)

    @app.post('/api/v1/exports/preview', dependencies=auth)
    def export_preview(body: dict):
        return exports.preview(body)

    @app.post('/api/v1/exports', dependencies=auth)
    def create_export(body: _Export):
        return exports.create_export(body.snapshot_id, fmt=body.format, template_version=body.template_version,
                                     idempotency_key=body.idempotency_key)

    @app.get('/api/v1/exports/{export_id}', dependencies=auth)
    def get_export(export_id: str):
        return exports.get_export(export_id)

    @app.post('/api/v1/exports/{export_id}/cancel', dependencies=auth)
    def cancel_export(export_id: str):
        return exports.cancel_export(export_id)

    @app.get('/api/v1/exports/{export_id}/download', dependencies=auth)
    def download_export(export_id: str, volume: str = Query('all', max_length=20)):
        return _ExportDownload(exports, export_id, volume)

    @app.get('/api/v1/analysis/connections', dependencies=auth)
    def connections():
        return {'items': analysis.list_connections()}

    @app.post('/api/v1/analysis/connections', dependencies=auth)
    def create_connection(body: dict):
        return analysis.create_connection(body)

    @app.patch('/api/v1/analysis/connections/{connection_id}', dependencies=auth)
    def edit_connection(connection_id: str, body: dict):
        return analysis.update_connection(connection_id, body)

    @app.delete('/api/v1/analysis/connections/{connection_id}', dependencies=auth)
    def delete_connection(connection_id: str):
        return analysis.delete_connection(connection_id)

    @app.post('/api/v1/analysis/connections/{connection_id}/test', dependencies=auth)
    def test_connection(connection_id: str):
        return analysis.test_connection(connection_id)

    @app.post('/api/v1/analysis/runs/prepare', dependencies=auth)
    def prepare_run(body: _AnalysisPrepare):
        return analysis.prepare_run(body.snapshot_id, body.connection_id, template_version=body.template_version)

    @app.post('/api/v1/analysis/runs', dependencies=auth)
    def start_run(body: _AnalysisRun):
        return analysis.start_run(body.snapshot_id, body.connection_id, body.confirm_token,
                                  idempotency_key=body.idempotency_key)

    @app.get('/api/v1/analysis/runs/{run_id}', dependencies=auth)
    def get_run(run_id: str):
        return analysis.get_run(run_id)

    @app.post('/api/v1/analysis/runs/{run_id}/cancel', dependencies=auth)
    def cancel_run(run_id: str):
        return analysis.cancel_run(run_id)

    @app.post('/api/v1/analysis/runs/{run_id}/retry', dependencies=auth)
    def retry_run(run_id: str):
        return analysis.retry_run(run_id)
