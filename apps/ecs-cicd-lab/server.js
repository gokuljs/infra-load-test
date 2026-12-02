'use strict';

const { createServer } = require('node:http');

const port = Number(process.env.PORT || '3000');
const version = process.env.RELEASE_TAG || 'local';

const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');

  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET' });
    response.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  const path = request.url.split('?')[0];
  if (path === '/healthz') {
    response.end(JSON.stringify({ status: 'ok' }));
  } else if (path === '/' || path === '/version') {
    response.end(JSON.stringify({ version }));
  } else {
    response.writeHead(404);
    response.end(JSON.stringify({ error: 'not found' }));
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Listening on port ${server.address().port}`);
});

process.once('SIGTERM', () => {
  server.close();
  setTimeout(() => server.closeAllConnections(), 10_000).unref();
});
