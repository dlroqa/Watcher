import test from 'node:test';
import assert from 'node:assert/strict';
import {isPublicIPv4,resolveProvider} from '../server/outbound.mjs';

test('outbound addresses reject private, local and reserved IPv4 ranges',()=>{
  for(const ip of ['0.0.0.1','10.1.2.3','100.64.0.1','127.0.0.1','169.254.169.254','172.16.0.1','192.168.0.1','198.18.0.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:127.0.0.1']) assert.equal(isPublicIPv4(ip),false,ip);
  assert.equal(isPublicIPv4('8.8.8.8'),true);
});
test('resolution rejects literals, mixed public/private answers and IPv6-only answers',async()=>{
  const resolver=answers=>async()=>answers;
  await assert.rejects(resolveProvider('https://127.0.0.1/',resolver([])));
  await assert.rejects(resolveProvider('http://example.com/',resolver([])));
  await assert.rejects(resolveProvider('https://example.com/',resolver([{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}])));
  await assert.rejects(resolveProvider('https://example.com/',resolver([{address:'2001:4860:4860::8888',family:6}])));
  assert.equal((await resolveProvider('https://example.com/v1',resolver([{address:'8.8.8.8',family:4}]))).address,'8.8.8.8');
});
