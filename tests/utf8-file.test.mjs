import test from 'node:test';
import assert from 'node:assert/strict';
import {readUtf8File} from '../web/utf8-file.js';

test('file decoding preserves valid Unicode and rejects malformed UTF-8',async()=>{
  assert.equal(await readUtf8File(new Blob(['café 🌱'])), 'café 🌱');
  for(const bytes of [[0xff],[0xc3],[0xe2,0x28,0xa1]])await assert.rejects(readUtf8File(new Blob([new Uint8Array(bytes)])),/not valid UTF-8/);
});
