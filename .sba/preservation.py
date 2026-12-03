"""更新前导出 D1 到同实例私有 R2，保留原业务对象并验证旧列行摘要。"""
from collections import Counter
import hashlib
import json
import os
import sqlite3
import time
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen
from contract import ROOT, Failure, require
from cloudflare import command

MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024


def name(value):
    import re
    require(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', value), 'ASSETLIBRARY_SNAPSHOT_INVALID')
    return '"' + value + '"'


def digest(row):
    return hashlib.sha256(json.dumps(list(row), ensure_ascii=False, separators=(',', ':'),
                                    default=lambda b: {'bytes': bytes(b).hex()}).encode()).hexdigest()


def row_digests(table, columns, rows):
    if table != 'uploads':
        return map(digest, rows)

    def upload_digests():
        state = columns.index('state')
        schedule = columns.index('reconcile_at')
        for row in rows:
            row = list(row)
            if row[state] == 'quarantined':
                # scheduleCheck 只更新下次核对时间，不改变状态、revision、对象或审计。
                timestamp = row[schedule]
                require(type(timestamp) is int and 0 < timestamp <= 2**53 - 1,
                        'ASSETLIBRARY_UPLOAD_SCHEDULE_INVALID')
                row[schedule] = None
            yield digest(row)

    return upload_digests()


def witness(raw):
    db = sqlite3.connect(':memory:')
    try:
        db.set_authorizer(lambda op, *_: sqlite3.SQLITE_DENY if op in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH) else sqlite3.SQLITE_OK)
        db.executescript(raw.decode('utf-8'))
        require(not db.execute('PRAGMA foreign_key_check').fetchall(), 'ASSETLIBRARY_SNAPSHOT_INVALID')
        result = {}
        for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").fetchall():
            columns = [r[1] for r in db.execute('PRAGMA table_info(' + name(table) + ')')]
            rows = db.execute('SELECT ' + ','.join(map(name, columns)) + ' FROM ' + name(table) + ' LIMIT 100001').fetchall()
            require(len(rows) <= 100000 and len(result) < 100, 'ASSETLIBRARY_SNAPSHOT_LIMIT')
            result[table] = {'columns': columns, 'rows': Counter(row_digests(table, columns, rows))}
        return result
    finally:
        db.close()


def backup_key(cloud, task_id, sha256):
    return f"{cloud.config['bucket']}/_sba_backups/{task_id}/{sha256}.sql"


def backup_env(cloud):
    return {**os.environ, 'CLOUDFLARE_ACCOUNT_ID': cloud.config['accountId'], 'WRANGLER_SEND_METRICS': 'false'}


def read_backup(cloud, task_id, sha256, verify_path):
    command(['node', str(ROOT / 'node_modules/wrangler/bin/wrangler.js'), 'r2', 'object', 'get',
             backup_key(cloud, task_id, sha256), '--file', str(verify_path), '--remote'], env=backup_env(cloud))
    with verify_path.open('rb') as file:
        raw = file.read(MAX_SNAPSHOT_BYTES + 1)
    require(0 < len(raw) <= MAX_SNAPSHOT_BYTES and hashlib.sha256(raw).hexdigest() == sha256,
            'ASSETLIBRARY_BACKUP_UNCONFIRMED')
    return raw


def backup(cloud, request, directory):
    endpoint = f"/d1/database/{cloud.config['database']['id']}/export"
    body = {'output_format': 'polling'}
    for _ in range(120):
        result = cloud.call(endpoint, 'POST', body)
        if result.get('status') == 'complete':
            url = result['result']['signed_url']
            parsed = urlsplit(url)
            require(parsed.scheme == 'https' and parsed.hostname.endswith('.cloudflarestorage.com') and not parsed.username,
                    'ASSETLIBRARY_SNAPSHOT_URL_INVALID')
            with urlopen(Request(url), timeout=60) as response:
                raw = response.read(MAX_SNAPSHOT_BYTES + 1)
            require(0 < len(raw) <= MAX_SNAPSHOT_BYTES, 'ASSETLIBRARY_SNAPSHOT_LIMIT')
            proof = witness(raw)
            path = directory / 'database-snapshot.sql'
            path.write_bytes(raw)
            sha256 = hashlib.sha256(raw).hexdigest()
            command(['node', str(ROOT / 'node_modules/wrangler/bin/wrangler.js'), 'r2', 'object', 'put',
                     backup_key(cloud, request['taskId'], sha256), '--file', str(path), '--remote'], env=backup_env(cloud))
            read_backup(cloud, request['taskId'], sha256, directory / 'database-snapshot-readback.sql')
            return proof
        require(result.get('status') == 'active' and isinstance(result.get('at_bookmark'), str), 'ASSETLIBRARY_BACKUP_UNCONFIRMED')
        body['current_bookmark'] = result['at_bookmark']
        time.sleep(1)
    raise Failure('ASSETLIBRARY_BACKUP_TIMEOUT')


def preserved(cloud, proof):
    for table, entry in proof.items():
        actual = Counter()
        for offset in range(0, 100001, 500):
            rows = cloud.query('SELECT ' + ','.join(map(name, entry['columns'])) + ' FROM ' + name(table) +
                               ' ORDER BY rowid LIMIT 500 OFFSET ?', [offset])
            actual.update(row_digests(table, entry['columns'], ([row[c] for c in entry['columns']] for row in rows)))
            if len(rows) < 500:
                break
        else:
            raise Failure('ASSETLIBRARY_PRESERVATION_LIMIT')
        require(not (entry['rows'] - actual), 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED')
    require(not cloud.query('PRAGMA foreign_key_check'), 'ASSETLIBRARY_FOREIGN_KEYS_INVALID')


def objects(cloud):
    cursor = ''
    start_after = ''
    last_key = None
    result = {}
    for _ in range(100):
        # 首页不发送空 cursor：真实 R2 会将它视为无效 continuation token。
        query = urlencode({'per_page': 1000, **({'cursor': cursor} if cursor else {}),
                           **({'start_after': start_after} if start_after else {})})
        page = cloud.call(f"/r2/buckets/{cloud.config['bucket']}/objects?{query}", envelope=True)
        require(isinstance(page.get('result'), list), 'ASSETLIBRARY_OBJECT_WITNESS_INVALID')
        # 真实响应可省略 result_info；只有空页才能直接作为终页。
        if not page['result'] and 'result_info' not in page:
            return result
        for item in page['result']:
            key = item['key']
            require(isinstance(key, str) and key and (last_key is None or key > last_key),
                    'ASSETLIBRARY_OBJECT_WITNESS_INVALID')
            last_key = key
            if key.startswith('_sba_backups/'):
                continue
            require(key not in result, 'ASSETLIBRARY_OBJECT_WITNESS_INVALID')
            result[key] = {k: item[k] for k in ('size', 'etag', 'last_modified')}
        if 'result_info' not in page:
            # 不把短页猜为完整：使用官方 start_after 继续到实际空页，包含备份键。
            start_after, cursor = last_key, ''
            continue
        info = page.get('result_info', {})
        if info.get('is_truncated') is False:
            return result
        require(isinstance(info.get('cursor'), str) and info['cursor'] and info['cursor'] != cursor,
                'ASSETLIBRARY_OBJECT_WITNESS_INVALID')
        cursor = info['cursor']
        start_after = ''
    raise Failure('ASSETLIBRARY_OBJECT_WITNESS_LIMIT')
