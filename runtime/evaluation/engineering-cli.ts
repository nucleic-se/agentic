import { selectProvider } from '../../providers/select.js';
import { engineering } from './engineering.js';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--local'))
    throw Error('Usage: npm run eval:engineering [-- --local MODEL]');
const provider = args.length ? await selectProvider({ provider: 'ollama', auth: 'local', model: args[1] }) : undefined;
const rows = await engineering(provider);
console.log(JSON.stringify(rows, null, 2));
if (rows.some((row) => !row.passed)) process.exitCode = 1;
