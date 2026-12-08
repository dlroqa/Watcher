import test from 'node:test';
import assert from 'node:assert/strict';
import {showDirectionalControls} from '../web/directional-display.js';

test('review displays direction controls while preserving ordinary Unicode',()=>{
  const original='نص 👩‍💻 \u061c\u200e\u200f\u202a\u202e\u2066\u2069\u206f end';
  assert.equal(showDirectionalControls(original),'نص 👩‍💻 ⟦U+061C⟧⟦U+200E⟧⟦U+200F⟧⟦U+202A⟧⟦U+202E⟧⟦U+2066⟧⟦U+2069⟧⟦U+206F⟧ end');
  assert.ok(original.includes('\u202e'));
});
