'use strict';
require('./lib.js')
  .run()
  .then(() => {
    process.exitCode = 0;
  });
