import { cpSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcSetup = resolve(root, 'src/setup');
const distSetup = resolve(root, 'dist/setup');

mkdirSync(distSetup, { recursive: true });
cpSync(srcSetup, distSetup, { recursive: true });
