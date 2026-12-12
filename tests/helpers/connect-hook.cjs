'use strict';
// The connection hook (connect.cjs) reduced to its managed-teams step, run as a child process by the tests: the
// project is the current folder and the environment is the hook's, as `mise run up` and an extension update run it.
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const {connect} = require('../../extensions/biz/connect.cjs');

process.exitCode = connect({env: process.env, run: script => script.endsWith('managed-teams.cjs')
  ? spawnSync(process.execPath, [path.join(__dirname, '../../extensions/biz/managed-teams.cjs')], {stdio: 'inherit', env: process.env}).status
  : 0});
