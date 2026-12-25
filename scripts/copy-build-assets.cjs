const { copyFileSync, mkdirSync } = require('node:fs');

mkdirSync('dist/utils', { recursive: true });
for (const file of ['cloudinaryUtils.js', 'cloudinaryUtils.d.ts']) {
  copyFileSync(`src/utils/${file}`, `dist/utils/${file}`);
}
copyFileSync('package.json', 'dist/package.json');
