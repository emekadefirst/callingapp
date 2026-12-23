import { loadConfig } from './src/config.ts';
import { startServer } from './src/server.ts';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const config = loadConfig();
const running = startServer(config);
const hasClient = config.staticDir ? existsSync(resolve(config.staticDir, 'index.html')) : false;

console.log(`appCall signaling is listening on ${running.url}`);
console.log(`  health: ${running.url}/api/health`);
console.log(
  hasClient
    ? `  app:    ${running.url}  (serving ${resolve(config.staticDir!)} )`
    : '  app:    build the client with `bun run build`, or use the Vite dev server',
);
if (!hasClient) {
  console.log('  dev:    Vite proxies /api and /ws to this process (see README)');
}

function shutdown(signal: string) {
  console.log(`\n${signal} received; closing signaling sockets...`);
  running.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
