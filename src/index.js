import { startServer } from './server.js';

const twiggy = await startServer();
console.log('Genie ' + twiggy.url + ' · MCP ' + twiggy.url + '/mcp');
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { void twiggy.close(); });
}
