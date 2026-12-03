"""匿名 Discovery 响应夹具。"""
from native_client import NACCOUNT_ISSUER

DISCOVERY = {
    'issuer': NACCOUNT_ISSUER,
    'authorization_endpoint': NACCOUNT_ISSUER + '/oauth2/v1/authorize',
    'token_endpoint': NACCOUNT_ISSUER + '/oauth2/v1/token',
    'userinfo_endpoint': NACCOUNT_ISSUER + '/oauth2/v1/userinfo',
    'revocation_endpoint': NACCOUNT_ISSUER + '/oauth2/v1/revoke',
    'end_session_endpoint': NACCOUNT_ISSUER + '/oauth2/v1/logout',
    'jwks_uri': NACCOUNT_ISSUER + '/.well-known/jwks.json',
    'code_challenge_methods_supported': ['S256'],
    'token_endpoint_auth_methods_supported': ['client_secret_basic', 'none'],
    'id_token_signing_alg_values_supported': ['RS256'],
}
