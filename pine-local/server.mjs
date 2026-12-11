import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { readSmallFile, requestSchema } from './config.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_IN_FLIGHT = 4;

function send(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function startPineServer({ service, endpointFile }) {
  const token = randomBytes(32).toString('base64url');
  const credential = Buffer.from(`Bearer ${token}`);
  let host;
  let running = 0;
  let closing;
  const server = createServer({ headersTimeout: 4_000, requestTimeout: 6_000, keepAliveTimeout: 3_000 }, async (request, response) => {
    if (request.headers.host !== host || request.headers.origin !== undefined) return send(response, 403, {});
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (provided.length !== credential.length || !timingSafeEqual(provided, credential)) return send(response, 401, {});
    if (request.method !== 'POST' || request.url !== '/v1/context') return send(response, 404, {});
    if (running >= MAX_IN_FLIGHT) return send(response, 503, {});
    if (request.headers['content-type']?.split(';')[0] !== 'application/json') return send(response, 415, {});
    if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return send(response, 413, {});
    running++;
    try {
      let bytes = 0;
      const body = [];
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) return send(response, 413, {});
        body.push(chunk);
      }
      let parsed;
      try { parsed = requestSchema.parse(JSON.parse(Buffer.concat(body).toString('utf8'))); }
      catch { return send(response, 400, {}); }
      try { send(response, 200, await service.read(parsed)); }
      catch { send(response, 503, {}); }
    } catch {
      send(response, 400, {});
    } finally { running--; }
  });
  try {
    await mkdir(dirname(endpointFile), { recursive: true, mode: 0o700 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    host = `127.0.0.1:${server.address().port}`;
    const origin = `http://${host}`;
    const lease = JSON.stringify({ origin, token });
    await writeFile(endpointFile, lease, { flag: 'wx', mode: 0o600 });
    return { origin, close() {
      return closing ??= (async () => {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
        try { if (await readSmallFile(endpointFile, 1024) === lease) await unlink(endpointFile); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      })();
    } };
  } catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }
}
