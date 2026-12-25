import { createApiKey } from './auth.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';

const [name = 'default', rate = '6000'] = process.argv.slice(2);
const db = createDb(loadConfig().DATABASE_URL);
const { key } = await createApiKey(db, name, Number(rate));
console.log(`API key for "${name}" (shown once, only its hash is stored):\n${key}`);
await db.end();
