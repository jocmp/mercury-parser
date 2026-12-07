import assert from 'assert';

import iconv from './iconv-lite';

describe('iconv-lite browser shim', () => {
  it('recognizes charsets TextDecoder supports', () => {
    assert.strictEqual(iconv.encodingExists('windows-1252'), true);
    assert.strictEqual(iconv.encodingExists('fake-charset'), false);
  });

  it('decodes legacy charsets', () => {
    const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);

    assert.strictEqual(iconv.decode(bytes, 'windows-1252'), 'café');
  });
});
