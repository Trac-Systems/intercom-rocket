import { once } from 'node:events';
import { createServer, request } from 'node:http';

export const FIXTURE_IP = '8.8.8.8';
export const FIXTURE_ORIGIN = 'http://news.example';
export const fixtureLookup = async () => [{ address: FIXTURE_IP, family: 4 }];

export async function linkFixture(t, respond) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    respond(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const dials = [];
  const options = {
    lookup: fixtureLookup,
    request(protocol, options, response) {
      // Record the address chosen by production code, then route the socket to the local fixture.
      dials.push({ protocol, options });
      return request({ ...options, hostname: '127.0.0.1', port: server.address().port }, response);
    },
  };
  return { requests, dials, options };
}

export function html(res, text, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(text);
}
