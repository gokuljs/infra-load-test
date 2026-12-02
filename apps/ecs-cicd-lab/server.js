'use strict';

const { createServer } = require('node:http');

const port = Number(process.env.PORT || '3000');
const version = process.env.RELEASE_TAG || 'local';
const categories = ['books', 'electronics', 'home', 'outdoors'];

const products = Array.from({ length: 100 }, (_, index) => {
  const id = index + 1;
  const category = categories[index % categories.length];

  return {
    id,
    name: `Sample product ${id}`,
    category,
    description: `Sample product ${id} from the ${category} catalog.`,
    price: { amountCents: 999 + index * 125, currency: 'USD' },
    inventory: { quantity: 10 + index % 40, warehouse: `warehouse-${1 + index % 3}` },
    tags: [category, 'sample'],
  };
});
const catalog = JSON.stringify({ version, count: products.length, products });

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
  } else if (path === '/') {
    response.end(catalog);
  } else if (path === '/version') {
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
