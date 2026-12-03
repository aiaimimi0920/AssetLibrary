"""本地 SQLite 和合成 SpringBok 任务验证；不读取生产快照或访问云端。"""
import copy
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / '.sba'))
import cloudflare
import contract
import native_client
import preservation
import repair
import springbok


def rejects(code, callback):
    try:
        callback()
    except contract.Failure as error:
        assert str(error) == code, error
    else:
        raise AssertionError(f'expected {code}')


RAW = b"""
CREATE TABLE uploads (id TEXT PRIMARY KEY, state TEXT, reconcile_at INTEGER, revision INTEGER, etag TEXT);
INSERT INTO uploads VALUES ('found','quarantined',100,2,'a'), ('waiting','pending',100,1,NULL);
CREATE TABLE objects (id TEXT PRIMARY KEY, reconcile_at INTEGER);
INSERT INTO objects VALUES ('object',100);
"""


class FixtureD1:
    def __init__(self):
        self.db = sqlite3.connect(':memory:')
        self.db.row_factory = sqlite3.Row
        self.db.executescript(RAW.decode())

    def query(self, sql, params=None):
        return [dict(row) for row in self.db.execute(sql, params or ())]


cloud = FixtureD1()
proof = preservation.witness(RAW)
cloud.db.execute("UPDATE uploads SET reconcile_at = ? WHERE id = 'found'", (2_000,))
preservation.preserved(cloud, proof)
assert cloud.db.execute("SELECT reconcile_at FROM uploads WHERE id = 'found'").fetchone()[0] == 2_000
for statement, code in (
    ("UPDATE uploads SET reconcile_at = 110 WHERE id = 'waiting'", 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'),
    ("UPDATE uploads SET reconcile_at = 0 WHERE id = 'found'", 'ASSETLIBRARY_UPLOAD_SCHEDULE_INVALID'),
    ("UPDATE uploads SET reconcile_at = 'invalid' WHERE id = 'found'", 'ASSETLIBRARY_UPLOAD_SCHEDULE_INVALID'),
    ("UPDATE uploads SET reconcile_at = 9007199254740992 WHERE id = 'found'", 'ASSETLIBRARY_UPLOAD_SCHEDULE_INVALID'),
    ("UPDATE uploads SET revision = 3 WHERE id = 'found'", 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'),
    ("UPDATE uploads SET state = 'missing' WHERE id = 'found'", 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'),
    ("UPDATE uploads SET etag = 'changed' WHERE id = 'found'", 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'),
    ("DELETE FROM uploads WHERE id = 'found'", 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'),
    ("UPDATE objects SET reconcile_at = 110", 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'),
):
    cloud.db.execute('SAVEPOINT candidate')
    cloud.db.execute(statement)
    rejects(code, lambda: preservation.preserved(cloud, proof))
    cloud.db.execute('ROLLBACK TO candidate')
    cloud.db.execute('RELEASE candidate')
cloud.db.close()

config = {**native_client.OFFICIAL_TARGET,
          'identity': {**native_client.OFFICIAL_IDENTITY, 'issuer': native_client.PRE_CUTOVER_ISSUER},
          'database': {'id': 'dd6dc465-2d9a-4ee6-800f-3033ffea0dc1', 'name': 'assetlibrary-db'},
          'bucket': 'assetlibrary-objects', 'scannerService': '', 'reviewers': []}
error = 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED'
parent = {'schemaVersion': 3, 'taskId': repair.CUTOVER_PARENT, 'action': 'update', **repair.CUTOVER_FAILED,
          'checks': [{'id': 'backup-created', 'passed': True}], 'status': 'unknown', 'errorCode': error}


def result_digest(result):
    return hashlib.sha256(json.dumps(result, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


request = {'schemaVersion': 3, 'taskId': 'dc-' + 'b' * 32, 'action': 'repair',
           'repository': 'aiaimimi0920/AssetLibrary', 'sourceSha': 'c' * 40,
           'applicationId': 'assetlibrary-cloudflare',
           'applicationVersion': contract.load(contract.ROOT / '.sba' / 'manifest.json')['version'],
           'environment': 'assetlibrary', 'configuration': config, 'previous': repair.CUTOVER_FAILED,
           'context': {'repairId': repair.CUTOVER_REPAIR, 'parentTaskId': repair.CUTOVER_PARENT,
                       'parentRunId': repair.CUTOVER_RUN, 'errorCode': error,
                       'requestDigest': repair.CUTOVER_REQUEST_DIGEST, 'resultDigest': result_digest(parent)}}
contract.validate(request, check_source=False)
assert repair.preflight_request(request)['previous'] == repair.CUTOVER_INSTALLED
assert repair.preflight_request(request)['action'] == 'update'
for field, value in (('parentTaskId', 'dc-' + 'd' * 32), ('parentRunId', 123), ('requestDigest', 'a' * 64)):
    bad = {**request, 'context': {**request['context'], field: value}}
    rejects('ASSETLIBRARY_REPAIR_INVALID', lambda: contract.validate(bad, check_source=False))
for changed in ({'status': 'failed'}, {'checks': []}, {'checks': [*parent['checks'], {'id': 'data-preserved', 'passed': True}]}):
    bad = {**request, 'context': {**request['context'], 'resultDigest': result_digest({**parent, **changed})}}
    rejects('ASSETLIBRARY_REPAIR_PARENT_MISMATCH', lambda: contract.validate(bad, check_source=False))
for field, value in (('bucket', 'mistaken-bucket'), ('database', {**config['database'], 'id': '1' * 36}),
                     ('identity', {**config['identity'], 'nativeClientId': 'wrong-native-client'})):
    bad = {**request, 'configuration': {**config, field: value}}
    rejects('ASSETLIBRARY_REPAIR_INVALID', lambda: contract.validate(bad, check_source=False))

temp_root = Path(os.environ.get('RUNNER_TEMP', contract.ROOT.parent.parent / 'linshi'))
temp_root.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix='assetlibrary-repair-test-', dir=temp_root) as tmp:
    output = Path(tmp)
    db_folder = output / 'db'
    db_folder.mkdir()
    migration = db_folder / '0001_fixture.sql'
    migration.write_text('SELECT 1;\n', encoding='utf-8')
    migration_row = {'name': migration.name, 'sha256': hashlib.sha256(migration.read_bytes()).hexdigest()}
    cloud = FixtureD1()
    with patch.object(cloud, 'query', return_value=[migration_row]) as query:
        cloudflare.migrate(cloud, output, verify_only=True)
        query.assert_called_once_with('SELECT name,sha256 FROM assetlibrary_migrations')
    with patch.object(cloud, 'query', return_value=[]):
        rejects('ASSETLIBRARY_UNAPPLIED_MIGRATION', lambda: cloudflare.migrate(cloud, output, verify_only=True))
    with patch.object(cloud, 'query', return_value=[{**migration_row, 'sha256': '0' * 64}]):
        rejects('ASSETLIBRARY_MIGRATION_CHANGED', lambda: cloudflare.migrate(cloud, output, verify_only=True))
    cloud.config = copy.deepcopy(config)

    def downloaded(args, **kwargs):
        assert args[2:6] == ['r2', 'object', 'get', f'{config["bucket"]}/_sba_backups/{repair.CUTOVER_PARENT}/{sha}.sql']
        Path(args[args.index('--file') + 1]).write_bytes(RAW)

    sha = hashlib.sha256(RAW).hexdigest()
    with patch.object(preservation, 'command', side_effect=downloaded):
        assert preservation.read_backup(cloud, repair.CUTOVER_PARENT, sha, output / 'ok.sql') == RAW
    with patch.object(preservation, 'command', side_effect=lambda args, **_: Path(args[-2]).write_bytes(b'tampered')):
        rejects('ASSETLIBRARY_BACKUP_UNCONFIRMED',
                lambda: preservation.read_backup(cloud, repair.CUTOVER_PARENT, sha, output / 'invalid.sql'))

    with patch.object(springbok, 'validate', lambda req: contract.validate(req, check_source=False)), \
         patch.dict('os.environ', {'SBA_EXECUTE': '1', 'RUNNER_TEMP': tmp}), \
         patch.object(springbok, 'preflight') as preflight, \
         patch.object(springbok, 'read_backup', return_value=RAW) as read_backup, \
         patch.object(springbok, 'objects', return_value={}), \
         patch.object(springbok, 'migrate') as migrate, \
         patch.object(springbok, 'backup', return_value=proof) as backup, \
         patch.object(springbok, 'publish') as publish, \
         patch.object(springbok, 'verify', return_value=[]):
        cloud.db.execute("UPDATE uploads SET reconcile_at = 250 WHERE id = 'found'")
        status, checks, code = springbok.execute(request, lambda _: cloud, lambda path: path)
        assert (status, code) == ('succeeded', None)
        assert all(check['passed'] for check in checks)
        assert {check['id'] for check in checks} >= {'parent-backup-preserved', 'backup-created', 'data-preserved'}
        assert preflight.call_args.args[1]['previous'] == repair.CUTOVER_INSTALLED
        assert read_backup.call_args.args[1:3] == (repair.CUTOVER_PARENT, repair.CUTOVER_BACKUP_DIGEST)
        assert migrate.call_count == 1 and migrate.call_args.kwargs == {'verify_only': True}
        assert backup.call_count == publish.call_count == 1

        cloud.db.execute("UPDATE uploads SET etag = 'unexplained' WHERE id = 'found'")
        status, checks, code = springbok.execute(request, lambda _: cloud, lambda path: path)
        assert (status, checks, code) == ('failed', [], error)
        assert backup.call_count == publish.call_count == 1
    cloud.db.close()

print('SBA_CUTOVER_REPAIR_CHECKS_PASSED')
