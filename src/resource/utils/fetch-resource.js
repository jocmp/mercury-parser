import isBrowser from 'utils/is-browser';

import {
  REQUEST_HEADERS,
  FETCH_TIMEOUT,
  MAX_FETCH_TIME,
  MAX_REDIRECTS,
  BAD_CONTENT_TYPES_RE,
  MAX_CONTENT_LENGTH,
} from './constants';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Headers that must not follow a redirect to another host.
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

export default async function fetchResource(url, parsedUrl, headers = {}) {
  const options = buildRequestOptions(url, parsedUrl, headers);

  const { response, body } = await get(options);

  try {
    validateResponse(response);
    return {
      body,
      response,
    };
  } catch (e) {
    return {
      error: true,
      message: e.message,
    };
  }
}

export function buildRequestOptions(url, parsedUrl, headers = {}) {
  parsedUrl = new URL(parsedUrl || encodeURI(url));
  headers = { ...REQUEST_HEADERS, ...headers };

  // fetch refuses URLs with credentials in them; send them as Basic auth.
  if (parsedUrl.username || parsedUrl.password) {
    if (findHeader(headers, 'authorization') === undefined) {
      const credentials = `${decodeURIComponent(
        parsedUrl.username
      )}:${decodeURIComponent(parsedUrl.password)}`;
      headers.authorization = `Basic ${btoa(credentials)}`;
    }
    parsedUrl.username = '';
    parsedUrl.password = '';
  }

  return {
    url: parsedUrl.href,
    headers,
    // Abort if no data arrives for this long.
    timeout: FETCH_TIMEOUT,
    // Abort once this many decompressed bytes have arrived, so an oversized
    // body or a gzip bomb cannot exhaust memory.
    maxResponseSize: MAX_CONTENT_LENGTH,
  };
}

// Fetch `options.url` and read its body into a Uint8Array, under a hard
// ceiling on total elapsed time. `options.timeout` only bounds idle gaps, so a
// response that trickles bytes just often enough would never time out on its
// own. `fetcher` is injectable for testing.
export async function get(
  options,
  { maxFetchTime = MAX_FETCH_TIME, fetcher = globalThis.fetch } = {}
) {
  const controller = new AbortController();
  const deadline = setTimeout(() => {
    controller.abort(
      timeoutError(`Fetch exceeded maximum time of ${maxFetchTime}ms`)
    );
  }, maxFetchTime);
  const idle = idleTimer(controller, options.timeout);

  try {
    const res = await followRedirects(
      options,
      controller.signal,
      fetcher,
      idle
    );
    const body = await readBody(res, options.maxResponseSize, idle);
    return { body, response: toResponse(res) };
  } catch (e) {
    throw withCause(e);
  } finally {
    clearTimeout(deadline);
    idle.clear();
  }
}

// Evaluate a response to ensure it's something we should be keeping.
// This does not validate in the sense of a response being 200 or not.
// Validation here means that we haven't found reason to bail from
// further processing of this url.
export function validateResponse(response, parseNon200 = false) {
  // Check if we got a valid status code
  // This isn't great, but I'm requiring a statusMessage to be set
  // before short circuiting b/c nock doesn't set it in tests
  // statusMessage only not set in nock response, in which case
  // I check statusCode, which is currently only 200 for OK responses
  // in tests
  if (
    (response.statusMessage && response.statusMessage !== 'OK') ||
    response.statusCode !== 200
  ) {
    if (!response.statusCode) {
      throw new Error(
        `Unable to fetch content. Original exception was ${response.error}`
      );
    } else if (!parseNon200) {
      throw new Error(
        `Resource returned a response status code of ${response.statusCode} and resource was instructed to reject non-200 status codes.`
      );
    }
  }

  const { 'content-type': contentType, 'content-length': contentLength } =
    response.headers;

  // Check that the content is not in BAD_CONTENT_TYPES
  if (BAD_CONTENT_TYPES_RE.test(contentType)) {
    throw new Error(
      `Content-type for this resource was ${contentType} and is not allowed.`
    );
  }

  // Check that the content length is below maximum
  if (contentLength > MAX_CONTENT_LENGTH) {
    throw new Error(
      `Content for this resource was too large. Maximum content length is ${MAX_CONTENT_LENGTH}.`
    );
  }

  return true;
}

// Grabs the last two pieces of the URL and joins them back together
// This is to get the 'livejournal.com' from 'erotictrains.livejournal.com'
export function baseDomain({ host }) {
  return host.split('.').slice(-2).join('.');
}

// Native fetch reports network failures as a bare 'fetch failed' with the
// detail (DNS, connection refused, TLS) in `cause`; surface it in the message.
function withCause(e) {
  if (!(e instanceof TypeError) || !e.cause) return e;

  const detail = e.cause.message || e.cause.code;
  const error = new Error(detail ? `${e.message}: ${detail}` : e.message, {
    cause: e.cause,
  });
  error.code = e.cause.code;
  return error;
}

function timeoutError(message) {
  const error = new Error(message);
  error.code = 'ETIMEDOUT';
  return error;
}

// Aborts `controller` when no progress is reported for `ms`. Call reset()
// whenever headers or body bytes arrive.
function idleTimer(controller, ms) {
  let timer;

  function clear() {
    clearTimeout(timer);
  }

  function reset() {
    clear();
    if (!ms) return;
    timer = setTimeout(() => {
      controller.abort(timeoutError(`Fetch timed out after ${ms}ms idle`));
    }, ms);
  }

  reset();
  return { reset, clear };
}

// Browsers keep their own cookies and hide redirect responses from scripts, so
// let them follow redirects. Elsewhere, follow them by hand with a cookie jar
// scoped to this one request: some sites set a cookie and redirect back to the
// same URL, expecting it on the next request.
async function followRedirects(options, signal, fetcher, idle) {
  if (isBrowser) {
    const res = await fetcher(options.url, {
      headers: options.headers,
      signal,
      redirect: 'follow',
    });
    idle.reset();
    return res;
  }

  const jar = [];
  const originalHost = new URL(options.url).hostname;
  let url = options.url;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const current = new URL(url);
    const headers = requestHeaders(
      options.headers,
      current.hostname === originalHost
    );
    const cookie = [
      findHeader(headers, 'cookie'),
      cookieHeader(jar, current),
    ].filter(Boolean);
    deleteHeader(headers, 'cookie');
    if (cookie.length) headers.cookie = cookie.join('; ');

    const res = await fetcher(url, { headers, signal, redirect: 'manual' });
    idle.reset();

    const location = res.headers.get('location');
    if (!REDIRECT_STATUSES.has(res.status) || !location) return res;

    storeCookies(jar, res.headers, current.hostname);
    if (res.body) await res.body.cancel();
    url = new URL(location, url).href;
  }

  throw new Error(`Fetch exceeded maximum of ${MAX_REDIRECTS} redirects`);
}

// The caller's headers for one hop, minus credentials once a redirect has
// left the original host.
function requestHeaders(headers, sameHost) {
  const result = { ...headers };
  if (!sameHost) {
    CREDENTIAL_HEADERS.forEach(name => deleteHeader(result, name));
  }
  return result;
}

function findHeader(headers, name) {
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

function deleteHeader(headers, name) {
  Object.keys(headers)
    .filter(k => k.toLowerCase() === name)
    .forEach(k => delete headers[k]);
}

function cookieHeader(jar, { hostname, protocol }) {
  return jar
    .filter(
      ({ domain, hostOnly, secure }) =>
        (!secure || protocol === 'https:') &&
        (hostOnly
          ? hostname === domain
          : hostname === domain || hostname.endsWith(`.${domain}`))
    )
    .map(({ name, value }) => `${name}=${value}`)
    .join('; ');
}

function storeCookies(jar, headers, hostname) {
  const setCookies =
    typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];

  setCookies.forEach(setCookie => {
    const [pair, ...attributes] = setCookie.split(';');
    const separator = pair.indexOf('=');
    if (separator < 1) return;

    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    const attribute = key => {
      const match = attributes
        .map(a => a.trim())
        .find(a => a.toLowerCase().split('=')[0] === key);
      if (match === undefined) return undefined;
      const equals = match.indexOf('=');
      return equals === -1 ? '' : match.slice(equals + 1).trim();
    };

    const domainAttribute = attribute('domain');
    const domain = domainAttribute
      ? domainAttribute.replace(/^\./, '').toLowerCase()
      : hostname;

    // Ignore cookies a host tries to set for a domain it doesn't belong to.
    if (hostname !== domain && !hostname.endsWith(`.${domain}`)) return;

    const index = jar.findIndex(
      cookie => cookie.name === name && cookie.domain === domain
    );
    if (index !== -1) jar.splice(index, 1);
    if (isExpired(attribute('max-age'), attribute('expires'))) return;

    jar.push({
      name,
      value,
      domain,
      hostOnly: !domainAttribute,
      secure: attribute('secure') !== undefined,
    });
  });
}

// A Set-Cookie with Max-Age <= 0 or an Expires in the past deletes the cookie.
// Max-Age wins when both are present.
function isExpired(maxAge, expires) {
  if (maxAge !== undefined && /^-?\d+$/.test(maxAge)) {
    return Number(maxAge) <= 0;
  }
  if (expires !== undefined) {
    const time = Date.parse(expires);
    return !Number.isNaN(time) && time <= Date.now();
  }
  return false;
}

// Read the body into one Uint8Array, aborting once it passes `maxSize`.
async function readBody(res, maxSize, idle) {
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    idle.reset();

    size += value.byteLength;
    if (size > maxSize) {
      await reader.cancel();
      throw new Error(
        `Content for this resource was too large. Maximum content length is ${maxSize}.`
      );
    }
    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  chunks.forEach(chunk => {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  });
  return body;
}

// The shape validateResponse and Resource expect: lowercase header names
// mapped to values, plus the status.
function toResponse(res) {
  return {
    statusCode: res.status,
    statusMessage: res.statusText,
    headers: Object.fromEntries(res.headers),
  };
}
