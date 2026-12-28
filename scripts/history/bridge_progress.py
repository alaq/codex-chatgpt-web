"""Private bridge-only progress snapshots. The archive keeps completed revisions.

Only completed visible messages are staged. Partial answers, reasoning, tool traces,
session data and project matches never enter this feed. Checkpoints stay behind an
unfinished turn so a later poll must revisit it before advancing.
"""
import json
import os
from pathlib import Path
import stat
import tempfile
import time
from archive import digest, UUID


def progress_delivery_fingerprint(info):
    return digest(['bridge-progress-delivery-v1', info.st_dev, info.st_ino,
                   info.st_size, info.st_mtime_ns, info.st_ctime_ns])

def completed_messages(data, normalized):
    return [m for m in normalized['messages']
            if (node := data['mapping'][m['node_id']]['message']).get('status') not in ('in_progress', 'pending')
            and (node.get('metadata') or {}).get('is_complete') is not False]


def progress_path(root, cid, *, create=False):
    directory = Path(root) / 'bridge-progress'
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('Unsafe bridge progress directory')
    return directory / (cid + '.json')


def progress_body(key, normalized, messages, revision, base):
    data = dict(normalized, messages=messages)
    for field in ('active_nodes', 'current_node', 'gizmo_id'):
        data.pop(field, None)
    return json.dumps({'account_key': key, 'data': data, 'revision': revision,
                       'base_revision': base, 'observed_at': time.time(), 'running': True})


def publish_progress(root, cid, body):
    # Archive.ingest has committed the unresolved marker under the CLI writer lock.
    path = progress_path(root, cid, create=True)
    fd, name = tempfile.mkstemp(prefix='.progress-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as out:
            out.write(body)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def progress_hash(root, cid):
    try:
        path = progress_path(root, cid)
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o077 or info.st_size > 32*1024*1024):
        raise ValueError('Unsafe progress record')
    return digest(path.read_bytes().decode('utf-8'))


def retire_progress(root, cid, expected):
    # Only the precise publication superseded by a committed capture.
    current = progress_hash(root, cid)
    if current is not None:
        if current not in expected:
            raise ValueError('Progress changed during publication')
        progress_path(root, cid).unlink()


def progress_candidates(root, allowed_ids=None):
    directory=Path(root)/'bridge-progress'
    if not directory.exists():return []
    info=directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077:raise ValueError('Unsafe progress directory')
    allowed = set(allowed_ids) if allowed_ids is not None else None
    files=sorted(directory.glob('*.json'))
    if allowed is not None:files=[file for file in files if file.stem in allowed]
    candidates=[]
    for file in files:
        cid=file.stem
        info=file.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077 or info.st_size>32*1024*1024:raise ValueError('Unsafe progress record')
        if not UUID.fullmatch(cid):raise ValueError('Progress conversation mismatch')
        candidates.append({'id':cid,'observed_at':info.st_mtime,'running':time.time()-info.st_mtime<300,
                           'delivery_fingerprint':progress_delivery_fingerprint(info),'path':file})
    candidates.sort(key=lambda item:(item['observed_at'],item['id']))
    return candidates[-100:]

def read_progress(root,account,allowed_ids=None, candidates=None):
    entries=[]
    for candidate in candidates if candidates is not None else progress_candidates(root,allowed_ids):
        file=candidate['path'];entry=json.loads(file.read_text());cid=entry['data']['id']
        if entry['account_key']!=account or not UUID.fullmatch(cid) or file.stem!=cid:raise ValueError('Progress account or conversation mismatch')
        entry['running']=time.time()-entry['observed_at']<300
        entries.append(entry)
    return entries
