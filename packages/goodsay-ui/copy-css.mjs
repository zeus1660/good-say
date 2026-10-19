import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const outputDirectory = resolve(packageRoot, 'dist');

await mkdir(outputDirectory, { recursive: true });
await copyFile(resolve(packageRoot, 'src/styles.css'), resolve(outputDirectory, 'styles.css'));
