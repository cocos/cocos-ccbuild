const { ps } = require('@ccbuild/utils');
const fs = require('fs-extra');
const { spawnSync } = require('child_process');
const del = require('del');
const chalk = require('chalk');

(async function () {
    const targetNodeModules = ps.join(__dirname, '../test/test-engine-source/node_modules');
    const installNodeModules = ps.join(__dirname, '../test/test-engine-source/node-modules-to-install');
    console.log(chalk.green('Removing test node_modules...'));
    await del(targetNodeModules, {force: true});

    console.log(chalk.green('Linking test node_modules...'));
    const npmCli = process.env.npm_execpath;
    const installArgs = ['install', '--no-package-lock', '--install-strategy', 'linked'];
    const installResult = spawnSync(
        npmCli ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm'),
        npmCli ? [npmCli, ...installArgs] : installArgs,
        {
            cwd: ps.join(__dirname, '../test/test-engine-source'),
            shell: !npmCli && process.platform === 'win32',
            stdio: 'inherit',
        },
    );
    if (installResult.error) {
        throw installResult.error;
    }
    if (installResult.status !== 0) {
        throw new Error(`Test dependency installation failed with exit code ${installResult.status}`);
    }
    
    console.log(chalk.green('Copying test node_modules...'));
    await fs.copy(installNodeModules, targetNodeModules);
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
