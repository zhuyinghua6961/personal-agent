'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [appDir, source] = process.argv.slice(2);
const main = appDir + '/dist/main.js';
let code = fs.readFileSync(main, 'utf8');
const start = 'const hasSingleInstanceLock = electron_1.app.requestSingleInstanceLock();';
const ready = '        createMainWindow();\n        if (config.serverOrigin || config.updateFeedUrl) {';
assert.equal(code.split(start).length, 2, 'expected the desktop-dev single-instance entry');
assert.equal(code.split(ready).length, 2, 'expected the desktop-dev ready entry');
code = code.replace(start,
  "const probe = process.env.PA_PROBE === '1' ? require('./sandbox-probe.cjs') : null;\n" +
  "if (probe) electron_1.app.setPath('userData', probe.userData);\n" + start);
code = code.replace(ready, ready.replace('createMainWindow();',
  'createMainWindow();\n        if (probe) void probe.run(mainWindow);'));
fs.copyFileSync(source, appDir + '/dist/sandbox-probe.cjs');
fs.writeFileSync(main, code);
