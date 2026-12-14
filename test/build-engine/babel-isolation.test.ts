import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import ps from 'path';

describe('Internal Babel configuration isolation', () => {
    test.each(['none', 'root-preset', 'root-plugin', 'babelrc'])('%s', async (configuration) => {
        const root = await fs.mkdtemp(ps.join(os.tmpdir(), 'ccbuild-babel-'));
        try {
            await fs.outputJson(ps.join(root, 'package.json'), { name: 'babel-isolation-fixture' });
            if (configuration === 'root-preset') {
                await fs.outputFile(ps.join(root, 'babel.config.cjs'),
                    'module.exports = { presets: [() => ({ overrides: [{ test: /\\.ts$/, plugins: [] }] })] };');
            } else if (configuration === 'root-plugin') {
                await fs.outputFile(ps.join(root, 'babel.config.cjs'),
                    'module.exports = { plugins: [() => ({ visitor: { Program() { throw Error("Unexpected root config"); } } })] };');
            } else if (configuration === 'babelrc') {
                await fs.outputFile(ps.join(root, '.babelrc.cjs'), 'throw Error("Unexpected babelrc");');
            }
            const base = ps.resolve(__dirname, '../../modules/build-engine/lib');
            const script = `
                const assert = require('assert');
                const vm = require('vm');
                const { buildEngine } = require(${JSON.stringify(base)});
                const { rpNamedChunk } = require(${JSON.stringify(ps.join(base, 'engine-js/rollup-plugins/systemjs-named-register-plugin.js'))});
                const { EngineBuilder } = require(${JSON.stringify(ps.join(base, 'engine-ts/engine-builder.js'))});
                (async () => {
                    for (const fileName of ['cc.js', 'chunks/shared.js']) {
                        const result = await rpNamedChunk().renderChunk.call({ warn: message => { throw Error(message); } },
                            'System.register([], function () { return { execute() {} }; });', { fileName }, {});
                        let registered;
                        vm.runInNewContext(result.code, { System: { register: name => { registered = name; } } });
                        assert.strictEqual(registered, fileName === 'cc.js' ? 'cc' : 'cocos-js/' + fileName);
                        assert(result.map);
                    }
                    for (const format of ['cjs', 'system', 'esm']) {
                        const result = await buildEngine.transform('export const value = 42;', format);
                        if (format === 'cjs') {
                            const exports = {};
                            vm.runInNewContext(result.code, { exports });
                            assert.strictEqual(exports.value, 42);
                        } else {
                            assert(result.code.includes(format === 'system' ? 'System.register' : 'export'));
                        }
                    }
                    const builder = new EngineBuilder();
                    assert.deepStrictEqual(builder._getDepIdList('sample.ts', 'import { x } from "./dep";'), ['./dep']);
                    const result = await builder._transform('sample.ts', 'const value: number = 42;');
                    assert(result.code.includes('42'));
                })().catch(error => { console.error(error); process.exitCode = 1; });
            `;
            execFileSync(process.execPath, ['-e', script], { cwd: root, stdio: 'pipe' });
        } finally {
            await fs.remove(root);
        }
    });
});
