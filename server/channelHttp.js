import { get } from 'node:https';
import { Readable } from 'node:stream';

// Channel hosts can take longer than Node's default 250 ms to establish IPv4
// when IPv6 is also advertised. The caller still enforces the overall deadline.
export function fetchChannelPage(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const request = get(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity' },
      signal,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 1500
    }, response => {
      const status = response.statusCode;
      if (status < 200 || status >= 300) {
        response.destroy();
        if (response.headers.location && [301, 302, 303, 307, 308].includes(status)) {
          reject(Object.assign(new Error('公开来源返回重定向'), { code: 'RESOURCE_SEARCH_REDIRECT', statusCode: 503 }));
        } else {
          resolve({ ok: false, status });
        }
        return;
      }
      resolve({ ok: true, status, body: Readable.toWeb(response) });
    });
    request.on('error', reject);
  });
}
