import { createHash, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

const TTL = 6 * 60 * 1000;
const MAX_ATTEMPTS = 2048;
const randomId = () => randomBytes(32).toString('hex');
const validChallenge = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const digest = value => createHash('sha256').update(value).digest();
const fail = () => new Error('OAuth request rejected');

export function createBroker(config, provider) {
  const redirect = new URL(config.redirectUri);
  if (redirect.protocol !== 'https:' || redirect.username || redirect.password || redirect.hash || redirect.search ||
      redirect.pathname !== '/v1/backup/oauth/callback' || !config.clientId || !config.clientSecret ||
      !Buffer.isBuffer(config.encryptionKey) || config.encryptionKey.length !== 32) throw fail();
  const attempts = new Map();
  const states = new Map();
  function remove(attempt) {
    attempts.delete(attempt.id);
    states.delete(attempt.state);
  }
  function cleanup() {
    for (const attempt of attempts.values()) if (attempt.expires <= Date.now()) remove(attempt);
  }
  function seal(refreshToken, account) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', config.encryptionKey, nonce);
    cipher.setAAD(Buffer.from('sidex-baidu-refresh-v1'));
    const value = Buffer.from(JSON.stringify({ refreshToken, account }));
    return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64url');
  }
  function unseal(handle) {
    if (typeof handle !== 'string' || handle.length > 16384) throw fail();
    const bytes = Buffer.from(handle, 'base64url');
    if (bytes.length < 29) throw fail();
    const cipher = createDecipheriv('aes-256-gcm', config.encryptionKey, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from('sidex-baidu-refresh-v1'));
    cipher.setAuthTag(bytes.subarray(-16));
    const value = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
    if (typeof value.refreshToken !== 'string' || typeof value.account !== 'string') throw fail();
    return value;
  }
  async function grant(token, expectedAccount, oldRefresh) {
    if (!token || typeof token.access_token !== 'string' || !token.access_token ||
        !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 ||
        typeof token.scope !== 'string') throw fail();
    const scopes = token.scope.split(/[\s,]+/);
    if (!scopes.includes('basic') || !scopes.includes('netdisk')) throw fail();
    const account = await provider.account(token.access_token);
    const refresh = token.refresh_token ?? oldRefresh;
    if (typeof account !== 'string' || !/^\d+$/.test(account) ||
        (expectedAccount && expectedAccount !== account) || typeof refresh !== 'string' || !refresh) throw fail();
    return { state: 'authorized', account, access_token: token.access_token, expires_in: token.expires_in,
      scope: token.scope, refreshHandle: seal(refresh, account) };
  }
  return {
    start({ challenge }) {
      cleanup();
      if (!validChallenge(challenge) || attempts.size >= MAX_ATTEMPTS) throw fail();
      const attempt = { id: randomId(), state: randomId(), challenge, expires: Date.now() + TTL, phase: 'pending' };
      attempts.set(attempt.id, attempt);
      states.set(attempt.state, attempt);
      const url = new URL('https://openapi.baidu.com/oauth/2.0/authorize');
      url.search = new URLSearchParams({ response_type: 'code', client_id: config.clientId, redirect_uri: config.redirectUri,
        scope: 'basic,netdisk', state: attempt.state }).toString();
      return { attemptId: attempt.id, authorizationUrl: url.toString() };
    },
    async callback({ state, code, error }) {
      cleanup();
      const attempt = states.get(state);
      if (!attempt || attempt.phase !== 'pending') throw fail();
      states.delete(state);
      attempt.phase = 'exchanging';
      try {
        if (error || typeof code !== 'string' || !code || code.length > 4096) throw fail();
        attempt.grant = await grant(await provider.exchange(code));
        if (attempt.expires <= Date.now()) throw fail();
        attempt.phase = 'authorized';
      } catch {
        attempt.phase = 'failed';
        throw fail();
      }
    },
    poll({ attemptId, verifier }) {
      cleanup();
      const attempt = attempts.get(attemptId);
      if (!attempt || typeof verifier !== 'string' || verifier.length > 256 ||
          !timingSafeEqual(digest(verifier), Buffer.from(attempt.challenge, 'hex'))) throw fail();
      if (attempt.phase === 'pending' || attempt.phase === 'exchanging') return { state: 'pending' };
      remove(attempt);
      return attempt.grant ?? { state: 'failed' };
    },
    async refresh({ refreshHandle }) {
      try {
        const value = unseal(refreshHandle);
        return await grant(await provider.refresh(value.refreshToken), value.account, value.refreshToken);
      } catch { throw fail(); }
    }
  };
}

export function baiduProvider(config) {
  async function token(fields) {
    // OAuth secrets are in the POST body, never a query string or log line.
    const result = await fetch('https://openapi.baidu.com/oauth/2.0/token', {
      method: 'POST', body: new URLSearchParams({ ...fields, client_id: config.clientId, client_secret: config.clientSecret }),
      redirect: 'error', signal: AbortSignal.timeout(20_000)
    });
    if (!result.ok) throw fail();
    return result.json();
  }
  return {
    exchange: code => token({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUri }),
    refresh: refreshToken => token({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    async account(accessToken) {
      const url = new URL('https://pan.baidu.com/rest/2.0/xpan/nas');
      url.search = new URLSearchParams({ method: 'uinfo', access_token: accessToken }).toString();
      const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      if (!result.ok) throw fail();
      const raw = await result.json();
      // Prevent unsafe JS integer rounding of user identifiers.
      if (raw.errno !== 0 || !(typeof raw.uk === 'string' || Number.isSafeInteger(raw.uk))) throw fail();
      return String(raw.uk);
    }
  };
}
