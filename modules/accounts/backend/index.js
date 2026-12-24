import { loadConfig } from './config.js';
import { createAccountsServer } from './server.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config') out.config = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const config = loadConfig(args.config);
const logger = {
  info: (...args) => console.log(`[${new Date().toISOString()}] [INFO]`, ...args),
  warn: (...args) => console.warn(`[${new Date().toISOString()}] [WARN]`, ...args),
  error: (...args) => console.error(`[${new Date().toISOString()}] [ERROR]`, ...args),
};

const app = createAccountsServer({ config, logger });
app.server.listen(config.port, config.host, () => {
  logger.info(`ops-accounts listening on http://${config.host}:${config.port}`);
  logger.info(`public key: ${app.keys.publicPath}`);
});
const shutdown = async () => {
  logger.info('shutting down ops-accounts...');
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
