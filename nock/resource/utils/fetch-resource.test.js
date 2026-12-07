import assert from 'assert';
import http from 'http';
import zlib from 'zlib';

import { record } from '../../test-recorder';
import fetchResource, {
  baseDomain,
  validateResponse,
  buildRequestOptions,
  get,
} from '../../../src/resource/utils/fetch-resource';
import { MAX_CONTENT_LENGTH } from '../../../src/resource/utils/constants';

describe('fetchResource(url)', () => {
  const recorder = record('fetch-resource-test');
  beforeAll(recorder.before);
  afterAll(recorder.after);

  it('returns appropriate json for bad url', async () => {
    const url = 'http://www.nytimes.com/500';
    const { error } = await fetchResource(url);

    assert.strictEqual(error, true);
  });

  it('passes custom headers in requests', async () => {
    // A GET request to this endpoint returns the list of all request headers as part of the response JSON
    const url = 'https://postman-echo.com/headers';
    const parsedUrl = new URL(url);
    const headers = {
      'my-custom-header': 'Lorem ipsum dolor sit amet',
    };
    const result = await fetchResource(url, parsedUrl, headers);
    const body = JSON.parse(new TextDecoder().decode(result.body));

    assert.strictEqual(
      body.headers['my-custom-header'],
      'Lorem ipsum dolor sit amet'
    );
  });

  it('returns bytes as its body', async () => {
    const url =
      'http://www.nytimes.com/2016/08/16/upshot/the-state-of-the-clinton-trump-race-is-it-over.html?_r=0';
    const result = await fetchResource(url);

    assert.ok(result.body instanceof Uint8Array);
  });

  it('fetches nyt', async () => {
    const url =
      'http://www.nytimes.com/2016/08/16/upshot/the-state-of-the-clinton-trump-race-is-it-over.html?_r=0';
    const { response } = await fetchResource(url);

    assert.strictEqual(response.statusCode, 200);
  });

  it('fetches domains', async () => {
    const url = 'http://theconcourse.deadspin.com/1786177057';
    const { response } = await fetchResource(url);

    assert.strictEqual(response.statusCode, 200);
  });

  it('fetches nyt', async () => {
    const url =
      'http://www.nytimes.com/2016/08/16/upshot/the-state-of-the-clinton-trump-race-is-it-over.html?_r=0';
    const { response } = await fetchResource(url);

    assert.strictEqual(response.statusCode, 200);
  });

  it('handles this gzip error', async () => {
    const url =
      'http://www.redcross.ca/blog/2016/11/photo-of-the-day--one-year-anniversary-of-the-end-of-ebola-in-sierra-leone';
    const { response } = await fetchResource(url);

    assert.strictEqual(response.statusCode, 200);
  });
});

describe('validateResponse(response)', () => {
  it('validates a response object', () => {
    const validResponse = {
      statusMessage: 'OK',
      statusCode: 200,
      headers: {
        'content-type': 'text/html',
        'content-length': 500,
      },
    };

    assert.strictEqual(validateResponse(validResponse), true);
  });

  it('throws an error if there is no status code', () => {
    const invalidResponse = {};

    assert.throws(() => {
      validateResponse(invalidResponse);
    }, /unable to fetch content/i);
  });

  it('throws an error if response code is not 200', () => {
    const invalidResponse = {
      statusCode: 500,
    };

    assert.throws(() => {
      validateResponse(invalidResponse);
    }, /instructed to reject non-200/i);
  });

  it('throws an error if response has bad content-type', () => {
    const invalidResponse = {
      statusMessage: 'OK',
      statusCode: 200,
      headers: {
        'content-type': 'image/gif',
        'content-length': 500,
      },
    };

    assert.throws(() => {
      validateResponse(invalidResponse);
    }, /content-type for this resource/i);
  });

  it('throws an error if response length is > max', () => {
    const invalidResponse = {
      statusMessage: 'OK',
      statusCode: 200,
      headers: {
        'content-type': 'text/html',
        'content-length': MAX_CONTENT_LENGTH + 1,
      },
    };

    assert.throws(() => {
      validateResponse(invalidResponse);
    }, /Content for this resource was too large/i);
  });
});

describe('fetch hardening', () => {
  it('bounds the response size', () => {
    const parsedUrl = new URL('http://example.com/');
    const options = buildRequestOptions('http://example.com/', parsedUrl, {});

    // Cap the streamed (decompressed) body so an oversized/chunked body or a
    // gzip bomb cannot exhaust memory.
    assert.strictEqual(options.maxResponseSize, MAX_CONTENT_LENGTH);
  });

  it('rejects a body larger than maxResponseSize', async () => {
    const fetcher = async () => new Response('x'.repeat(11));

    await assert.rejects(
      () =>
        get({ url: 'http://example.com/', maxResponseSize: 10 }, { fetcher }),
      /too large/i
    );
  });

  it('carries cookies across redirects within one request only', async () => {
    const seen = [];
    const fetcher = async (url, { headers }) => {
      seen.push({ url, cookie: headers.cookie });
      if (seen.length === 1) {
        return new Response(null, {
          status: 301,
          headers: [
            ['location', url],
            ['set-cookie', 'session=abc; path=/'],
          ],
        });
      }
      return new Response('ok');
    };
    const options = { url: 'http://example.com/a', maxResponseSize: 100 };

    const { response } = await get(options, { fetcher });
    await get(options, { fetcher });

    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(seen[0].cookie, undefined);
    assert.strictEqual(seen[1].cookie, 'session=abc');
    // A new request starts with an empty jar.
    assert.strictEqual(seen[2].cookie, undefined);
  });

  it('does not send cookies to another host', async () => {
    const seen = [];
    const fetcher = async (url, { headers }) => {
      seen.push(headers.cookie);
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: [
            ['location', 'http://other.com/'],
            ['set-cookie', 'session=abc'],
          ],
        });
      }
      return new Response('ok');
    };

    await get(
      { url: 'http://example.com/', maxResponseSize: 100 },
      { fetcher }
    );

    assert.strictEqual(seen[1], undefined);
  });

  it('drops credential headers when a redirect leaves the host', async () => {
    const seen = [];
    const fetcher = async (url, { headers }) => {
      seen.push(headers);
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://other.com/' },
        });
      }
      return new Response('ok');
    };

    await get(
      {
        url: 'https://example.com/',
        headers: { Authorization: 'Bearer secret', Cookie: 'a=1', 'x-ok': '1' },
        maxResponseSize: 100,
      },
      { fetcher }
    );

    assert.strictEqual(seen[0].Authorization, 'Bearer secret');
    assert.deepStrictEqual(seen[1], { 'x-ok': '1' });
  });

  it('merges a caller cookie with cookies set during redirects', async () => {
    const seen = [];
    const fetcher = async (url, { headers }) => {
      seen.push(headers);
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: [
            ['location', url],
            ['set-cookie', 's=2'],
          ],
        });
      }
      return new Response('ok');
    };

    await get(
      {
        url: 'https://example.com/',
        headers: { Cookie: 'paywall=1' },
        maxResponseSize: 100,
      },
      { fetcher }
    );

    assert.deepStrictEqual(seen[0], { cookie: 'paywall=1' });
    assert.deepStrictEqual(seen[1], { cookie: 'paywall=1; s=2' });
  });

  it('honors Secure and expiry on redirect cookies', async () => {
    const seen = [];
    const fetcher = async (url, { headers }) => {
      seen.push(headers.cookie);
      if (seen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: [
            ['location', 'https://example.com/b'],
            ['set-cookie', 'gone=1'],
          ],
        });
      }
      if (seen.length === 2) {
        return new Response(null, {
          status: 302,
          headers: [
            ['location', 'http://example.com/c'],
            ['set-cookie', 'sid=x; Secure'],
            ['set-cookie', 'gone=1; Max-Age=0'],
            ['set-cookie', 'kept=1; Expires=Fri, 01 Jan 2100 00:00:00 GMT'],
          ],
        });
      }
      return new Response('ok');
    };

    await get(
      { url: 'https://example.com/a', maxResponseSize: 100 },
      { fetcher }
    );

    assert.strictEqual(seen[1], 'gone=1');
    // sid is Secure and the last hop is http; gone was deleted.
    assert.strictEqual(seen[2], 'kept=1');
  });

  it('sends URL credentials as Basic auth', () => {
    const options = buildRequestOptions('http://user:pass@example.com/x');

    assert.strictEqual(options.url, 'http://example.com/x');
    assert.strictEqual(
      options.headers.authorization,
      `Basic ${btoa('user:pass')}`
    );
  });

  it('names the cause of a network failure', async () => {
    const fetcher = async () => {
      const cause = new Error('getaddrinfo ENOTFOUND nope.invalid');
      cause.code = 'ENOTFOUND';
      throw new TypeError('fetch failed', { cause });
    };

    await assert.rejects(
      () => get({ url: 'http://nope.invalid/' }, { fetcher }),
      e => e.code === 'ENOTFOUND' && /fetch failed: getaddrinfo/.test(e.message)
    );
  });

  it('gives up after too many redirects', async () => {
    const fetcher = async url =>
      new Response(null, { status: 302, headers: { location: url } });

    await assert.rejects(
      () => get({ url: 'http://example.com/' }, { fetcher }),
      /redirects/i
    );
  });

  it('decodes raw deflate from servers that mislabel it', async () => {
    // Old IIS servers send raw deflate as `Content-Encoding: deflate`. A real
    // server is used because nock's fetch interceptor cannot decode it.
    const html = '<html><body>hi</body></html>';
    const server = http.createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html',
        'content-encoding': 'deflate',
      });
      res.end(zlib.deflateRawSync(html));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
      const { body } = await get({
        url: `http://127.0.0.1:${server.address().port}/`,
        maxResponseSize: 100,
      });
      assert.strictEqual(new TextDecoder().decode(body), html);
    } finally {
      server.close();
    }
  });

  it('aborts a fetch that exceeds the maximum total time', async () => {
    let aborted = false;
    // A fetch that never responds, like a slow-trickle response that keeps
    // resetting the idle timeout.
    const hangingFetcher = (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason);
        });
      });

    await assert.rejects(
      () =>
        get(
          { url: 'http://example.com/' },
          { maxFetchTime: 20, fetcher: hangingFetcher }
        ),
      e => /exceeded maximum/i.test(e.message) && e.code === 'ETIMEDOUT'
    );
    assert.strictEqual(aborted, true);
  });

  it('aborts a fetch that goes idle', async () => {
    const hangingFetcher = (url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      });

    await assert.rejects(
      () =>
        get(
          { url: 'http://example.com/', timeout: 20 },
          { fetcher: hangingFetcher }
        ),
      e => /idle/i.test(e.message) && e.code === 'ETIMEDOUT'
    );
  });
});

describe('baseDomain(parsedUrl)', () => {
  it('returns the base domain, excluding subdomain', () => {
    const url = 'https://www.npmjs.com/package/request#streaming';
    const parsedUrl = new URL(url);

    assert.strictEqual(baseDomain(parsedUrl), 'npmjs.com');
  });

  it('returns the base domain as is if no subdomain', () => {
    const url = 'https://npmjs.com/package/request#streaming';
    const parsedUrl = new URL(url);

    assert.strictEqual(baseDomain(parsedUrl), 'npmjs.com');
  });
});
