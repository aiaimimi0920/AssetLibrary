"""纯本地合同与假云后端测试，不执行 CLI 或云变更。"""
import copy
import hashlib
import json
from pathlib import Path
import sys
from unittest.mock import patch
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / '.sba'))
import contract
import cloudflare
import preservation
import springbok
import repair
import static_assets
import base64
from sba_identity_fixture import DISCOVERY

config = {'accountId': 'a' * 32, 'worker': 'assetlibrary-test', 'origin': 'https://assetlibrary.test',
          'identity': {'issuer': 'https://auth.aiaimimi.com', 'clientId': 'assetlibrary-client'},
          'database': {'id': '00000000-0000-4000-8000-000000000001', 'name': 'assetlibrary-db'},
          'bucket': 'assetlibrary-objects', 'scannerService': '', 'reviewers': []}
request = {'schemaVersion': 3, 'taskId': 'dc-' + 'b' * 32, 'action': 'deploy',
           'repository': 'aiaimimi0920/AssetLibrary', 'sourceSha': 'c' * 40,
           'applicationId': 'assetlibrary-cloudflare',
           'applicationVersion': contract.load(contract.ROOT / '.sba' / 'manifest.json')['version'],
           'environment': 'assetlibrary', 'configuration': config, 'previous': None}
contract.validate(request, check_source=False)
try:
    contract.validate({**request, 'applicationVersion': '0.0.0-invalid'}, check_source=False)
    raise AssertionError('mismatched application version accepted')
except contract.Failure:
    pass
native = copy.deepcopy(config)
native['identity']['nativeClientId'] = 'loom-client'
assert contract.settings(native)['identity']['nativeClientId'] == 'loom-client'
for invalid in ('', 'assetlibrary-client', '../invalid'):
    native['identity']['nativeClientId'] = invalid
    try:
        contract.settings(native)
        raise AssertionError('invalid native client accepted')
    except contract.Failure:
        pass
for key, value in [('origin', 'https://evil.test/path'), ('accountId', '../other'),
                   ('scannerService', 'assetlibrary-test'), ('reviewers', ['x', 'x'])]:
    bad = copy.deepcopy(request)
    bad['configuration'][key] = value
    try:
        contract.validate(bad, check_source=False)
        raise AssertionError('invalid configuration accepted')
    except contract.Failure:
        pass


with patch.object(springbok, 'validate', lambda req: req):
    preview = {**request, 'action': 'preview'}
    with patch.object(springbok, 'Cloud', side_effect=AssertionError('cloud called')):
        assert springbok.execute(preview)[0:3:2] == ('failed', 'ASSETLIBRARY_PREVIEW_NOT_IMPLEMENTED')
    verification = {**request, 'action': 'verify'}
    with patch.object(springbok, 'verify_public', return_value=[{'id': 'observed', 'passed': True}]), \
         patch.object(springbok, 'migrate', side_effect=AssertionError('verify wrote data')):
        def no_cloud(_):
            raise AssertionError('independent verification requested a cloud credential')
        assert springbok.execute(verification, cloud_factory=no_cloud)[0] == 'succeeded'
    with patch.dict('os.environ', {'SBA_EXECUTE': '1'}), \
         patch.object(springbok, 'preflight', side_effect=contract.Failure('ASSETLIBRARY_TARGET_EXISTS')):
        assert springbok.execute(request, cloud_factory=lambda _: object())[0] == 'failed'
    with patch.dict('os.environ', {'SBA_EXECUTE': '1'}), \
         patch.object(springbok, 'preflight'), \
         patch.object(springbok, 'migrate', side_effect=RuntimeError('private details')):
        result = springbok.execute(request, cloud_factory=lambda _: object(), output_builder=lambda p: p)
        assert result == ('unknown', [], 'ASSETLIBRARY_EXECUTION_UNCONFIRMED')

raw = b'CREATE TABLE items(id TEXT PRIMARY KEY, value TEXT); INSERT INTO items VALUES("a","preserve");'
proof = preservation.witness(raw)


class Rows:
    def __init__(self, value):
        self.value = value
    def query(self, sql, params=None):
        if sql == 'PRAGMA foreign_key_check':
            return []
        return [{'id': 'a', 'value': self.value}]


preservation.preserved(Rows('preserve'), proof)
try:
    preservation.preserved(Rows('changed'), proof)
    raise AssertionError('changed data accepted')
except contract.Failure:
    pass

class FakeCloud:
    def __init__(self):
        self.config = copy.deepcopy(config)
        self.calls = []
        self.existing = None
        self.tables = []
        self.public = False
        self.domains = []
    def call(self, path, method='GET', body=None, content_type='', missing=False, envelope=False):
        self.calls.append((path, method, body))
        if method != 'GET':
            return {}
        if path == '/workers/domains':
            return self.domains
        if path.endswith('/settings'):
            return self.existing
        if path.endswith('/domains/managed'):
            return {'enabled': self.public}
        if path.endswith('/domains/custom'):
            return {'domains': []}
        raise AssertionError(path)
    def query(self, sql, params=None):
        return self.tables


with patch.object(cloudflare, 'public_json', return_value=DISCOVERY):
    cloudflare.preflight(FakeCloud(), request)
    for field, value in [('existing', {}), ('tables', [{'name': 'existing'}]), ('public', True),
                         ('domains', [{'hostname': 'assetlibrary.test', 'service': 'someone-else'}])]:
        fake = FakeCloud()
        setattr(fake, field, value)
        try:
            cloudflare.preflight(fake, request)
            raise AssertionError('unsafe target accepted')
        except contract.Failure:
            assert all(method == 'GET' for _, method, _ in fake.calls)
for field, value in [('token_endpoint_auth_methods_supported', ['client_secret_basic']),
                     ('issuer', 'https://account.aiaimimi.com'),
                     ('jwks_uri', 'https://account.aiaimimi.com/.well-known/jwks.json')]:
    with patch.object(cloudflare, 'public_json', return_value={**DISCOVERY, field: value}):
        fake = FakeCloud()
        try:
            cloudflare.preflight(fake, request)
            raise AssertionError('unsafe discovery accepted')
        except contract.Failure as error:
            assert str(error) == 'ASSETLIBRARY_IDENTITY_CONTRACT_INVALID'
            assert all(method == 'GET' for _, method, _ in fake.calls)

scratch = contract.ROOT.parent.parent / 'linshi'
with tempfile.TemporaryDirectory(prefix='sba-unit-', dir=scratch) as temp:
    output = Path(temp)
    raw = b'export default {fetch(){return new Response("test")}}'
    (output / 'index.js').write_bytes(raw)
    (output / 'manifest.json').write_text(json.dumps({'modules': {}, 'artifacts': {'index.js': hashlib.sha256(raw).hexdigest()}}), encoding='utf-8')
    for action in ('deploy', 'update'):
        fake = FakeCloud()
        cloudflare.publish(fake, {**request, 'action': action}, output)
        upload = next(body for path, method, body in fake.calls if method == 'PUT' and path.endswith('/assetlibrary-test'))
        assert (b'NACCOUNT_SESSION_KEY' in upload) == (action == 'deploy')
        assert b'"keep_bindings": ["secret_text"]' in upload
        assert b'"SCANNER"' not in upload
        assert not any('containers' in path for path, _, _ in fake.calls)
    (output / 'index.js').write_bytes(b'changed')
    fake = FakeCloud()
    try:
        cloudflare.publish(fake, request, output)
        raise AssertionError('changed artifact accepted')
    except contract.Failure:
        assert not fake.calls

    # 验证 Workers Static Assets 的三种上传路径与本地篡改拦截
    (output / 'index.js').write_bytes(raw)
    pub_dir = output / 'public'
    pub_dir.mkdir()
    html_bytes = b'<!doctype html><title>Trove</title>'
    (pub_dir / 'index.html').write_bytes(html_bytes)
    static_spec = {
        'files': {
            '/index.html': {
                'file': 'public/index.html',
                'hash': 'a' * 32,
                'size': len(html_bytes),
                'sha256': hashlib.sha256(html_bytes).hexdigest(),
                'contentType': 'text/html; charset=utf-8',
            }
        },
        'config': {'html_handling': 'auto-trailing-slash', 'not_found_handling': 'none', '_headers': '/*\n  X-Content-Type-Options: nosniff\n'},
    }
    (output / 'manifest.json').write_text(json.dumps({
        'modules': {},
        'staticAssets': static_spec,
        'artifacts': {'index.js': hashlib.sha256(raw).hexdigest(), 'public/index.html': hashlib.sha256(html_bytes).hexdigest()},
    }), encoding='utf-8')

    def make_jwt(payload):
        seg = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip('=')
        return f'e30.{seg}.sig'

    # 1) buckets 为空时直接使用会话 JWT，不发起文件上传
    fake = FakeCloud()
    orig_call = fake.call
    fake.call = lambda path, method='GET', body=None, *a, **kw: (
        {'jwt': 'cached-jwt', 'buckets': []}
        if path.endswith('/assets-upload-session') else orig_call(path, method, body, *a, **kw)
    )
    cloudflare.publish(fake, request, output)
    worker_put = next(body for path, method, body in fake.calls if method == 'PUT' and path.endswith('/assetlibrary-test'))
    assert b'"jwt": "cached-jwt"' in worker_put
    assert b'"RATE_LIMIT_PUBLIC"' in worker_put and b'"PUBLIC_EDGE_CACHE_SECONDS"' in worker_put

    # 2) 批量 multipart base64 上传模式与单文件上传模式
    for single_mode in (False, True):
        uploaded_calls = []
        session_jwt = make_jwt({'wrangler_single_asset_uploads': single_mode})
        fake = FakeCloud()
        fake.base = 'https://api.cloudflare.invalid/client/v4/accounts/' + 'a' * 32
        orig_call = fake.call
        fake.call = lambda path, method='GET', body=None, *a, **kw: (
            {'jwt': session_jwt, 'buckets': [['a' * 32]]}
            if path.endswith('/assets-upload-session') else orig_call(path, method, body, *a, **kw)
        )
        with patch.object(static_assets, '_upload_with_jwt',
                          side_effect=lambda base, tok, p, b, ct: (uploaded_calls.append((tok, p, b, ct)) or {'jwt': 'done-jwt'})):
            cloudflare.publish(fake, request, output)
        assert len(uploaded_calls) == 1
        tok, up_path, up_body, up_ct = uploaded_calls[0]
        assert tok == session_jwt
        if single_mode:
            assert up_path == '/workers/assets/upload/' + 'a' * 32
            assert up_body == html_bytes
        else:
            assert up_path == '/workers/assets/upload?base64=true'
            assert base64.b64encode(html_bytes) in up_body

    # 3) 静态文件字节篡改在任何云请求前失败
    (pub_dir / 'index.html').write_bytes(b'tampered')
    fake = FakeCloud()
    try:
        cloudflare.publish(fake, request, output)
        raise AssertionError('tampered static asset accepted')
    except contract.Failure as err:
        assert str(err) == 'ASSETLIBRARY_ARTIFACT_CHANGED'
        assert not fake.calls
ready = {'status': 'ready', 'checks': {'identity': 'available', 'database': 'available', 'storage': 'available'},
         'distribution': {'status': 'available', 'mode': 'unscanned-packages', 'malwareScanning': 'not_required'}}
responses = [{'sourceSha': request['sourceSha'], 'version': request['applicationVersion']}, ready,
             {'enabled': True, 'principal': None},
             {'status': 'ready', 'checks': {'database': 'available', 'storage': 'available'}},
             {'items': [], 'nextAfter': None}]
with patch.object(cloudflare, 'public_json', side_effect=responses) as get:
    observed = cloudflare.verify_public(request)
    assert {row['id'] for row in observed} >= {'trove-schema-and-storage', 'trove-public-feed'}
    paths = ['/healthz', '/readyz', '/auth/session', '/readyz/games', '/v1/games/feed?limit=1']
    assert [args.args[0] for args in get.call_args_list] == [config['origin'] + path for path in paths]
for index, payload, expected in [
    (3, {'status': 'ready', 'checks': {'database': 'unavailable'}}, 'ASSETLIBRARY_GAME_READINESS_FAILED'),
    (4, {'items': [], 'nextAfter': False}, 'ASSETLIBRARY_GAME_FEED_FAILED'),
]:
    with patch.object(cloudflare, 'public_json', side_effect=responses[:index] + [payload]):
        try:
            cloudflare.verify_public(request)
            raise AssertionError('invalid game readiness accepted')
        except contract.Failure as error:
            assert str(error) == expected
for broken in [{**ready, 'checks': {}}, {**ready, 'distribution': {'status': 'allowed'}}, {**ready, 'status': 'degraded'}]:
    with patch.object(cloudflare, 'public_json', side_effect=[responses[0], broken]):
        try:
            cloudflare.verify_public(request)
            raise AssertionError('invalid readiness accepted')
        except contract.Failure:
            pass
class ObjectPages:
    def __init__(self, pages):
        self.config = config
        self.pages = iter(pages)
        self.paths = []
    def call(self, path, **kwargs):
        assert kwargs == {'envelope': True}
        self.paths.append(path)
        return next(self.pages)


empty = ObjectPages([{'result': []}])
assert preservation.objects(empty) == {}
assert empty.paths == ['/r2/buckets/assetlibrary-objects/objects?per_page=1000']
item = {'key': 'private/object', 'size': 3, 'etag': 'abc', 'last_modified': '2026-10-15T00:00:00Z'}
pages = ObjectPages([
    {'result': [{**item, 'key': '_sba_backups/proof.sql'}], 'result_info': {'is_truncated': True, 'cursor': 'next+/='}},
    {'result': [item], 'result_info': {'is_truncated': False}},
])
assert preservation.objects(pages) == {item['key']: {key: item[key] for key in ('size', 'etag', 'last_modified')}}
assert pages.paths[1].endswith('cursor=next%2B%2F%3D')
unpaged = ObjectPages([{'result': [item]}, {'result': []}])
assert preservation.objects(unpaged)[item['key']]['size'] == 3
assert unpaged.paths[1].endswith('start_after=private%2Fobject')
backup_only = ObjectPages([{'result': [{**item, 'key': '_sba_backups/proof.sql'}]}, {'result': []}])
assert preservation.objects(backup_only) == {}
assert backup_only.paths[1].endswith('start_after=_sba_backups%2Fproof.sql')
bounded = ObjectPages([{'result': [{**item, 'key': f'object/{index:04d}'}]} for index in range(100)])
try:
    preservation.objects(bounded)
    raise AssertionError('partial object witness accepted at page limit')
except contract.Failure as error:
    assert str(error) == 'ASSETLIBRARY_OBJECT_WITNESS_LIMIT'
assert len(bounded.paths) == 100
for broken in [
    [{'result': [item]}, {'result': [item]}],
    [{'result': [], 'result_info': {'is_truncated': True, 'cursor': ''}}],
    [{'result': [item], 'result_info': {'is_truncated': True, 'cursor': 'next'}},
     {'result': [item], 'result_info': {'is_truncated': False}}],
    [{'result': [], 'result_info': {'is_truncated': True, 'cursor': 'next'}},
     {'result': [], 'result_info': {'is_truncated': True, 'cursor': 'next'}}],
]:
    try:
        preservation.objects(ObjectPages(broken))
        raise AssertionError('incomplete or duplicate object witness accepted')
    except contract.Failure:
        pass
repair_request = {**request, 'action': 'repair', 'previous': repair.FAILED,
                  'context': {'repairId': 'r2-pagination-v041', 'parentTaskId': 'dc-' + 'd' * 32,
                              'parentRunId': 123, 'requestDigest': 'e' * 64,
                              'errorCode': 'ASSETLIBRARY_CLOUDFLARE_REQUEST_FAILED'}}
parent_result = {'schemaVersion': 3, 'taskId': repair_request['context']['parentTaskId'], 'action': 'update',
                 **repair.FAILED, 'status': 'failed', 'checks': [],
                 'errorCode': repair_request['context']['errorCode']}
repair_request['context']['resultDigest'] = hashlib.sha256(json.dumps(
    parent_result, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
contract.validate(repair_request, check_source=False)
assert repair.preflight_request(repair_request)['previous'] == repair.INSTALLED
for field, value in [('repairId', 'other-repair'), ('parentRunId', True),
                     ('resultDigest', 'f' * 64), ('parentTaskId', request['taskId'])]:
    bad = copy.deepcopy(repair_request)
    bad['context'][field] = value
    try:
        contract.validate(bad, check_source=False)
        raise AssertionError('invalid repair accepted')
    except contract.Failure:
        pass
with patch.object(springbok, 'validate', lambda req: contract.validate(req, check_source=False)), \
     patch.dict('os.environ', {'SBA_EXECUTE': '1'}), \
     patch.object(springbok, 'preflight') as before, \
     patch.object(springbok, 'backup', return_value=proof), \
     patch.object(springbok, 'objects', return_value={}), \
     patch.object(springbok, 'migrate'), patch.object(springbok, 'preserved'), \
     patch.object(springbok, 'publish'), \
     patch.object(springbok, 'verify', return_value=[{'id': 'deployed-bindings', 'passed': True}]):
    result = springbok.execute(repair_request, cloud_factory=lambda _: object(), output_builder=lambda p: p)
    assert result[0] == 'succeeded'
    assert before.call_args.args[1]['previous'] == repair.INSTALLED
    assert {'repair-completed', 'data-preserved', 'unchanged-resources-verified', 'service-ready'} <= {c['id'] for c in result[1]}
    with patch.object(springbok, 'preserved', side_effect=contract.Failure('ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED')):
        assert springbok.execute(repair_request, cloud_factory=lambda _: object(), output_builder=lambda p: p)[0] == 'unknown'
print('SBA_CHECKS_PASSED')
