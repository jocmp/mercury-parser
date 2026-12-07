// this is a shim for the browser build; iconv-lite doubles build size, and
// the browser's built-in TextDecoder already handles the charsets pages use.
function encodingExists(label) {
  try {
    new TextDecoder(label);
    return true;
  } catch {
    return false;
  }
}

function decode(content, encoding) {
  return new TextDecoder(encoding).decode(content);
}

export default { encodingExists, decode };
