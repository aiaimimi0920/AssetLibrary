"""仅接受与受核验的原部署证据匹配的修复。"""
import hashlib
import json
import re
from contract import require
from native_client import is_official_identity, native_client_id, LOOM_CLIENT_ID

INSTALLED = {'sourceSha': '778b17eb3ed89ef09cd47d4ea225d8e2022abe75', 'applicationVersion': '0.4.0'}
FAILED = {'sourceSha': 'c8068aa608d20bbb37ebba9b7df9c594f0c20553', 'applicationVersion': '0.4.1'}
CUTOVER_REPAIR = 'upload-reconcile-witness-v0420'
CUTOVER_INSTALLED = {'sourceSha': 'f1506f8022d00391a8418ac2e2281ab109b8890d', 'applicationVersion': '0.4.19'}
CUTOVER_FAILED = {'sourceSha': 'e5a402ec69519f44f62abba6c07925eb5ca2a247', 'applicationVersion': '0.4.20'}
CUTOVER_PARENT = 'dc-b0f1e21df0dd4f33bbe224a9e8fbd8be'
CUTOVER_RUN = 47162156136
CUTOVER_REQUEST_DIGEST = '8f40e097ffb3a8cd02dc98df7bbaba5c93e740e5323d4ab56deb951b7fb727cb'
CUTOVER_BACKUP_DIGEST = 'c0d9050d4bff3a3dacd370515ceea9df07781da899ff11b9f5e2a87c3d99511b'


def validate_repair(request):
    context = request.get('context')
    require(isinstance(context, dict) and set(context) == {
        'repairId', 'parentTaskId', 'parentRunId', 'requestDigest', 'resultDigest', 'errorCode'},
        'ASSETLIBRARY_REPAIR_INVALID')
    require(isinstance(context['parentTaskId'], str) and
            re.fullmatch(r'dc-[a-f0-9]{32}', context['parentTaskId']) and
            context['parentTaskId'] != request['taskId'] and
            type(context['parentRunId']) is int and context['parentRunId'] > 0,
            'ASSETLIBRARY_REPAIR_INVALID')
    require(all(isinstance(context[key], str) and re.fullmatch(r'[a-f0-9]{64}', context[key])
                for key in ('requestDigest', 'resultDigest')), 'ASSETLIBRARY_REPAIR_INVALID')
    if context['repairId'] == CUTOVER_REPAIR:
        config = request['configuration']
        require(request['environment'] == 'assetlibrary' and is_official_identity(config) and
                native_client_id(config) == LOOM_CLIENT_ID and config['bucket'] == 'assetlibrary-objects' and
                config['database'] == {'id': 'dd6dc465-2d9a-4ee6-800f-3033ffea0dc1', 'name': 'assetlibrary-db'} and
                context['parentTaskId'] == CUTOVER_PARENT and context['parentRunId'] == CUTOVER_RUN and
                context['requestDigest'] == CUTOVER_REQUEST_DIGEST and request['previous'] == CUTOVER_FAILED and
                context['errorCode'] == 'ASSETLIBRARY_DATA_PRESERVATION_UNCONFIRMED', 'ASSETLIBRARY_REPAIR_INVALID')
        failed, status, checks, installed = (
            CUTOVER_FAILED, 'unknown', [{'id': 'backup-created', 'passed': True}], CUTOVER_INSTALLED)
    else:
        require(context['repairId'] == 'r2-pagination-v041' and request['previous'] == FAILED and
                context['errorCode'] == 'ASSETLIBRARY_CLOUDFLARE_REQUEST_FAILED', 'ASSETLIBRARY_REPAIR_INVALID')
        failed, status, checks, installed = FAILED, 'failed', [], INSTALLED
    # SpringBok 核验原制品；应用再核实际停止点，不接受更晚的写后结果。
    expected = {'schemaVersion': 3, 'taskId': context['parentTaskId'], 'action': 'update',
                **failed, 'status': status, 'checks': checks, 'errorCode': context['errorCode']}
    digest = hashlib.sha256(json.dumps(expected, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    require(context['resultDigest'] == digest, 'ASSETLIBRARY_REPAIR_PARENT_MISMATCH')
    return installed


def preflight_request(request):
    installed = validate_repair(request)
    return {**request, 'action': 'update', 'previous': installed}
