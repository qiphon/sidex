import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createBroker } from '../../tools/baidu-backup-broker/broker.mjs';

const verifier = randomBytes(32).toString('hex');
const challenge = createHash('sha256').update(verifier).digest('hex');
const cfg = { clientId:'test-client', clientSecret:'test-secret', redirectUri:'https://example.test/v1/backup/oauth/callback', encryptionKey:randomBytes(32) };
function fixture() {
  let exchanged=0;
  let refreshed=0;
  const broker=createBroker(cfg,{
    exchange: async code=>{assert.equal(code,'test-code');exchanged++;return { access_token:'fake-access',refresh_token:'fake-refresh',expires_in:3600,scope:'basic netdisk' };},
    refresh: async token=>{assert.equal(token,'fake-refresh');refreshed++;return { access_token:'renewed-access',refresh_token:'fake-refresh',expires_in:3600,scope:'basic netdisk' };},
    account: async ()=> '12345',
  });
  return {broker, counts:()=>[exchanged,refreshed]};
}
test('OAuth authorization binds callback state and one-time desktop verifier', async()=>{
  const {broker,counts}=fixture();
  const start=broker.start({challenge});
  const url=new URL(start.authorizationUrl);
  assert.equal(url.hostname,'openapi.baidu.com');
  assert.equal(url.searchParams.get('scope'),'basic,netdisk');
  assert.equal(url.searchParams.get('redirect_uri'),cfg.redirectUri);
  assert.equal((broker.poll({attemptId:start.attemptId,verifier})).state,'pending');
  await assert.rejects(()=>broker.callback({state:'wrong',code:'test-code'}));
  await broker.callback({state:url.searchParams.get('state'),code:'test-code'});
  assert.throws(()=>broker.poll({attemptId:start.attemptId,verifier:'wrong'}));
  const grant=broker.poll({attemptId:start.attemptId,verifier});
  assert.equal(grant.account,'12345');
  assert.equal(grant.access_token,'fake-access');
  assert.equal(grant.refresh_token,undefined);
  assert.ok(!grant.refreshHandle.includes('fake-refresh'));
  assert.throws(()=>broker.poll({attemptId:start.attemptId,verifier}));
  await assert.rejects(()=>broker.callback({state:url.searchParams.get('state'),code:'test-code'}));
  assert.deepEqual(counts(),[1,0]);
  const renewed=await broker.refresh({refreshHandle:grant.refreshHandle});
  assert.equal(renewed.access_token,'renewed-access');
  assert.equal(renewed.account,'12345');
  assert.deepEqual(counts(),[1,1]);
});
test('invalid challenge and tampered refresh handles fail closed',async()=>{
  const {broker}=fixture();
  assert.throws(()=>broker.start({challenge:'not-a-digest'}));
  await assert.rejects(()=>broker.refresh({refreshHandle:'malformed'}));
});
