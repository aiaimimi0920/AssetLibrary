"""版本管理的正式站点集成；公开客户端标识不是凭据，不改写平台原始配置。"""

LOOM_CLIENT_ID = 'E2C4ea99CC5Fee924b9023D76986397f7593282D25AF979d727D26eaB09A0c10'
LEGACY_TROVE_CLIENT_ID = 'D95A55EBb9016D9A95bd20c9d19E01CEf8ae46B021C3990Ec053214D54E874e2'
NACCOUNT_ISSUER = 'https://auth.aiaimimi.com'
PRE_CUTOVER_ISSUER = 'https://naccount-auth.aiaimimi.com'
OFFICIAL_TARGET = {
    'accountId': 'bea2e3be0577ee4f7b3ffae4df6f53bb',
    'worker': 'assetlibrary',
    'origin': 'https://assetlibrary.aiaimimi.com',
}
OFFICIAL_IDENTITY = {
    'issuer': NACCOUNT_ISSUER,
    'clientId': '1F55EDc6b445F3E8d0787B227171dea1917bE2E2bb72bf768c16f17655c8cc9f',
}


def is_official_identity(config):
    identity = config['identity']
    return (all(config.get(key) == value for key, value in OFFICIAL_TARGET.items())
            and identity['clientId'] == OFFICIAL_IDENTITY['clientId']
            and identity['issuer'] in (NACCOUNT_ISSUER, PRE_CUTOVER_ISSUER))


def native_client_id(config):
    identity = config['identity']
    # 新实例可显式登记自己的独立客户端；既有 binding 的变更仍由 preflight 拒绝。
    if 'nativeClientId' in identity:
        return identity['nativeClientId']
    if is_official_identity(config):
        return LOOM_CLIENT_ID
    return ''


def legacy_trove_client_id(config):
    return LEGACY_TROVE_CLIENT_ID if is_official_identity(config) else ''
