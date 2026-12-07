'use strict';
const fs = require('node:fs');
const path = require('node:path');

const directories = [];
process.once('exit', () => {
  for (const directory of directories.reverse()) {
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error('Failed to remove test fixture', directory, error);
      process.exitCode = 1;
    }
  }
});

module.exports = function tempDir(prefix) {
  const directory = fs.mkdtempSync(prefix);
  directories.push(path.resolve(directory));
  return directory;
};
