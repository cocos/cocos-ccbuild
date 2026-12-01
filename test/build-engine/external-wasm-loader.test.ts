import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import ps from 'path';
import { runInNewContext } from 'vm';

describe('WASM subpackage Babel configuration isolation', () => {
    test.each(['none', 'root-preset', 'babelrc'])('%s', async (configuration) => {
        const root = await fs.mkdtemp(ps.join(os.tmpdir(), 'ccbuild-wasm-babel-'));
        try {
            const externalRoot = ps.join(root, 'external');
            await fs.outputFile(ps.join(externalRoot, 'example.wasm'), Buffer.from([0, 97, 115, 109]));
            await fs.outputFile(ps.join(root, 'entry.js'), 'export { default } from "external:example.wasm";');
            if (configuration === 'root-preset') {
                // Like a TypeScript preset, this preset requires a filename for matching.
                await fs.outputFile(ps.join(root, 'babel.config.cjs'),
                    `module.exports = {
                        presets: [function () { return { overrides: [{ test: /\\.ts$/, plugins: [] }] }; }],
                        plugins: [function () { return { visitor: { Program() {
                            throw new Error('Root Babel configuration must not transform internal modules');
                        } } }; }],
                    };`);
            } else if (configuration === 'babelrc') {
                await fs.outputJson(ps.join(root, 'package.json'), { name: 'wasm-babel-fixture' });
                await fs.outputFile(ps.join(externalRoot, '.babelrc.cjs'),
                    'throw new Error("External Babel configuration must not be loaded");');
            }

            const pluginPath = ps.resolve(__dirname, '../../modules/build-engine/lib/engine-js/rollup-plugins/external-wasm-loader.js');
            const script = `
                const { rollup } = require(${JSON.stringify(require.resolve('@ccbuild/bundler'))});
                const { externalWasmLoader } = require(${JSON.stringify(pluginPath)});
                (async () => {
                    const bundle = await rollup.core.rollup({
                        input: 'entry.js',
                        plugins: [externalWasmLoader({
                            externalRoot: ${JSON.stringify(externalRoot)},
                            nativeCodeBundleMode: 'wasm',
                            cullMeshopt: false,
                            wasmSubpackage: true,
                        })],
                    });
                    try {
                        await bundle.write({ dir: 'out', format: 'system' });
                    } finally {
                        await bundle.close();
                    }
                })().catch(error => { console.error(error); process.exitCode = 1; });
            `;
            execFileSync(process.execPath, ['-e', script], { cwd: root, stdio: 'pipe' });
            const code = await fs.readFile(ps.join(root, 'out/chunks/game.js'), 'utf8');
            expect(code).toContain('System.register("external:example.wasm"');
            expect(code).toContain('assets/example.wasm');
            const exported: Record<string, unknown> = {};
            runInNewContext(code, {
                console: { log: () => {} },
                System: {
                    register: (name: string, dependencies: string[], declare: Function) => {
                        expect(name).toBe('external:example.wasm');
                        expect(dependencies).toEqual([]);
                        declare((key: string, value: unknown) => { exported[key] = value; }).execute();
                    },
                },
            });
            expect(exported.default).toBe('assets/example.wasm');
            expect(await fs.readFile(ps.join(root, 'out/assets/example.wasm'))).toEqual(Buffer.from([0, 97, 115, 109]));
        } finally {
            await fs.remove(root);
        }
    });
});
