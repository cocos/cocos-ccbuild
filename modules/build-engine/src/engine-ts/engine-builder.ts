import * as fs from 'fs-extra';
import * as ps from 'path';
import { babel as Transformer } from '@ccbuild/transformer';
import { StatsQuery } from '@ccbuild/stats-query';
import { toExtensionLess, formatPath, asserts } from '@ccbuild/utils';
import * as json5 from 'json5';
import dedent from 'dedent';
import { glob } from 'glob';

import ConstantManager = StatsQuery.ConstantManager;
import { FieldDecoratorHelper } from './field-decorator-helper';
import { externalWasmLoaderFactory } from './plugins/external-wasm-loader';
import { nodeModuleLoaderFactory } from './plugins/node-module-loader';
import { moduleQueryPlugin } from './plugins/module-query-plugin';
import { ITsEnginePlugin } from './plugins/interface';
import { ModuleQuery } from '@ccbuild/modularize';

import babel = Transformer.core;
import t = babel.types;
import traverse = babel.traverse;
type ImportTypes = babel.NodePath<babel.types.ImportDeclaration> | babel.NodePath<babel.types.ExportDeclaration>;
const pluginSyntaxTS = Transformer.plugins.syntaxTS;
const syntaxDecorators = Transformer.plugins.syntaxDecorators;

export namespace EngineBuilder {

    export interface IBuildOptions {
        root: string;
        features?: string[],
        platform: ConstantManager.PlatformType;
        mode: ConstantManager.ModeType;
        flagConfig: Partial<ConstantManager.IFlagConfig>;
        outDir?: string;
    }
    export interface IBuildResult {
        [outputFile: string]: IHandleResult;
    }
    export interface IHandleResult {
        code: string;
        file: string;
        originalId: string;
        resolvedId: string;
        map: any;
    }
    export interface ITransformResult {
        code: string;
        map?: any;
    }
}

export class EngineBuilder {
    private _options!: EngineBuilder.IBuildOptions;
    private _moduleQuery!: ModuleQuery;
    private _entries: string[] = [];
    private _entriesForPass2: Set<string> = new Set<string>();
    private _virtual2code: Record<string, string> = {};
    private _virtualOverrides: Record<string, string> = {};
    private _buildTimeConstants!: ConstantManager.BuildTimeConstants;
    private _moduleOverrides!: Record<string, string>;
    // Wildcard tsconfig `paths` aliases (e.g. "@cocos/engine/*": ["*"]) that cannot be
    // stored as exact keys; matched by prefix/suffix and expanded at resolve time.
    private _wildcardOverrides: Array<{ prefix: string; suffix: string; target: string }> = [];
    private _buildResult: EngineBuilder.IBuildResult = {};
    private _resolveExtension: string[] = ['.ts', '.js', '.json'];  // not an option
    // TODO: for now OH global interface conflict with Rect and Path, struct
    // so we need to rename them.
    private _renameMap: Record<string, string> = {
        Rect: 'RectAlias',
        Path: 'PathAlias',
        struct: 'structAlias',
    };
    private _fieldDecoratorHelper = new FieldDecoratorHelper();
    private _plugins: ITsEnginePlugin[] = [];
    private _excludeTransform = [
        /native\/external\//
    ];
    private _handledCache: Record<string, boolean> = {};

    public async build (options: EngineBuilder.IBuildOptions): Promise<EngineBuilder.IBuildResult> {
        const { root } = options;
        this._buildResult = {};
        const handleIdList = async (idList: string[]): Promise<void> => {
            for (const id of idList) {
                const handleResult = await this._handleId(id);
                if (handleResult) {
                    this._buildResult[handleResult.file] = handleResult;
                }
            }
        };
        
        await this._initOptions(options);
        await this._initPlugins(options);

        for (const plugin of this._plugins) {
            if (plugin.buildStart) {
                await plugin.buildStart();
            }
        }
        // pass1: build ts for native engine
        console.log('[Build Engine]: pass1 - traverse and compile modules');
        console.time('pass1');
        await handleIdList(this._entries);
        console.timeEnd('pass1');

        // pass2: build web version for jsb type declarations
        console.log('[Build Engine]: pass2 - apply jsb interface info');
        console.time('pass2');
        this._handledCache = {};  // clear cache
        while (this._entriesForPass2.size !== 0) {
            const entries2 = Array.from(this._entriesForPass2);
            this._entriesForPass2.clear();
            this._moduleOverrides = Object.entries(this._moduleOverrides).reduce((result, [k, v]) => {
                if (!fs.existsSync(k) || !entries2.includes(k)) {
                    result[k] = v;
                }
                return result;
            }, {} as Record<string, string>);
            await handleIdList(entries2);
        }
        console.timeEnd('pass2');


        if (options.outDir) {
            for (const file in this._buildResult) {
                const res = this._buildResult[file];
                const output = ps.join(options.outDir, ps.relative(root, file));
                fs.outputFileSync(output, res.code, 'utf8');
            }

            this._buildIndex();
            await this._copyTypes();
        }

        for (const plugin of this._plugins) {
            if (plugin.buildEnd) {
                await plugin.buildEnd();
            }
        }

        return this._buildResult;
    }

    private async _initPlugins (options: EngineBuilder.IBuildOptions): Promise<void> {
        this._moduleQuery = new ModuleQuery({
            engine: options.root,
            platform: options.platform,
        });
        this._plugins.push(
            moduleQueryPlugin(this._moduleQuery),
            nodeModuleLoaderFactory(),
            externalWasmLoaderFactory({
                engineRoot: options.root,
                outDir: options.outDir,
                cullMeshopt: options.flagConfig.CULL_MESHOPT ?? false,
            }),
        );
    }

    private async _initOptions (options: EngineBuilder.IBuildOptions): Promise<void> {
        this._options = options;
        const { root, flagConfig, platform, mode } = options;
        const statsQuery = await StatsQuery.create(root);
        const constantManager = statsQuery.constantManager;

        const features: string[] = options.features ?? statsQuery.getFeatures();
        const featureUnits = statsQuery.getUnitsOfFeatures(features);
        this._entries = featureUnits.map(fu => formatPath(statsQuery.getFeatureUnitFile(fu)));
        this._buildTimeConstants = constantManager.genBuildTimeConstants({
            platform,
            mode,
            flags: flagConfig,
        });
        const intrinsicFlags = statsQuery.getIntrinsicFlagsOfFeatures(features);
        Object.assign(this._buildTimeConstants, intrinsicFlags);
        
        this._moduleOverrides = statsQuery.evaluateModuleOverrides({
            mode: options.mode,
            platform: options.platform,
            buildTimeConstants: this._buildTimeConstants,
        });
        this._moduleOverrides = Object.entries(this._moduleOverrides).reduce((result, [k, v]) => {
            result[formatPath(k)] = formatPath(v);
            return result;
        }, {} as Record<string, string>);
        // paths in tsconfig.json 
        const tsconfigFile = ps.join(root, './tsconfig.json');
        if (fs.existsSync(tsconfigFile)) {
            const tsconfigContent = fs.readFileSync(tsconfigFile, 'utf8');
            const tsconfig = json5.parse(tsconfigContent);
            const compilerOptions = tsconfig.compilerOptions;
            if (compilerOptions && compilerOptions.baseUrl && compilerOptions.paths) {
                for (const [key, paths] of Object.entries(compilerOptions.paths) as any) {
                    const target = formatPath(ps.join(ps.dirname(tsconfigFile), compilerOptions.baseUrl, paths[0]));
                    if (key.includes('*')) {
                        // Wildcard alias, e.g. "@cocos/engine/*": ["*"]. The captured
                        // sub-path is substituted into the target template at resolve time.
                        const [prefix, suffix = ''] = key.split('*');
                        this._wildcardOverrides.push({ prefix, suffix, target });
                    } else {
                        this._moduleOverrides[key] = target;
                    }
                }
            }
        }

        // Module override targets in cc.config.json (e.g. pal overrides) are written
        // extension-less; the js/rollup build resolves the extension automatically, but
        // the native ts builder resolves files itself, so complete the real file
        // extension here to keep `_resolve`/`_getOverrideId` and the pass2 comparison consistent.
        for (const key of Object.keys(this._moduleOverrides)) {
            this._moduleOverrides[key] = this._completeOverrideExtension(this._moduleOverrides[key])!;
        }

        this._virtual2code['internal:constants'] = constantManager.exportStaticConstants({
            platform,
            mode,
            flags: flagConfig,
        });
        this._virtual2code[this._fieldDecoratorHelper.getModuleName()] = this._fieldDecoratorHelper.genModuleSource();

        for (const virtualName in this._virtual2code) {
            this._virtualOverrides[virtualName] = formatPath(ps.join(root, '__virtual__', virtualName.replace(/:/g, '_'))) + '.ts';
        }

    }

    private async _handleId (idOrSource: string, importer?: string): Promise<EngineBuilder.IHandleResult | void> {
        const resolvedId = await this._resolve(idOrSource, importer);
        if (typeof resolvedId === 'undefined') {
            throw new Error(`Cannot resolve module: ${idOrSource} ${importer ? `in file ${importer}` : ''}`);
        }
        // In case circular reference
        if (this._handledCache[resolvedId]) {
            return;
        }
        this._handledCache[resolvedId] = true;

        const code = await this._load(resolvedId);
        if (typeof code === 'undefined') {
            throw new Error(`Cannot load module: ${resolvedId} ${importer ? `in file ${importer}` : ''}`);
        }

        const overrideId = this._getOverrideId(idOrSource, importer);

        // handle output file
        let file = overrideId || resolvedId;
        if (file.endsWith('.json')) {
            file = file.slice(0, -5) + '.ts';
        }

        if (this._buildResult[file]) {
            // skip cached file
            return this._buildResult[file];
        }

        const depIdList: string[] = this._getDepIdList(file, code);
        // we handle the dep module first, because we need to get the resolved dep id to transform the import specifier in current module.
        for (const depId of depIdList) {
            await this._handleId(depId, file);
        }

        const transformResult = await this._transform(resolvedId, code);
        const handleResult = this._buildResult[file] = {
            code: transformResult.code,
            file,
            originalId: idOrSource,
            resolvedId,
            map: transformResult.map,
        };

        return handleResult;
    }

    private _getOverrideId (id: string, importer?: string): string | void {
        let overrideId: string | void | undefined;
        for (const p of this._plugins) {
            overrideId = p.transformId?.(id, importer);
            if (overrideId) {
                return overrideId;
            }
        }
        if (id in this._virtualOverrides) {
            overrideId = this._virtualOverrides[id];
        } else if (id in this._moduleOverrides) {
            overrideId = this._moduleOverrides[id];
        } else if (!ps.isAbsolute(id) && importer) {
            const absolutePath = this._resolveRelative(id, importer);
            if (absolutePath && this._moduleOverrides[absolutePath] === importer) {
                this._entriesForPass2.add(absolutePath);  // for next pass
                return;
            }
            if (absolutePath && absolutePath in this._moduleOverrides) {
                overrideId = this._moduleOverrides[absolutePath];
            }
        }
        if (!overrideId) {
            // wildcard tsconfig path alias, e.g. `@cocos/engine/*` -> engine source
            overrideId = this._resolveWildcardOverride(id);
        }
        return overrideId;
    }

    private async _resolve (id: string, importer?: string): Promise<string | void> {
        for (const p of this._plugins) {
            const resolvedId = await p.resolve?.(id, importer);
            if (resolvedId) {
                return resolvedId;
            }
        }
        if (!importer) {
            return id;  // entry
        } else if (id in this._virtualOverrides) {
            return id;  // virtual module does not have real fs path
        } else if (id in this._moduleOverrides) {
            return this._moduleOverrides[id];
        } else if (ps.isAbsolute(id)) {
            return id;
        } else {
            const resolved = this._resolveRelative(id, importer);
            if (resolved) {
                return this._moduleOverrides[resolved] ?? resolved;
            }
        }
        // wildcard tsconfig path alias, e.g. `@cocos/engine/*` -> engine source
        return this._resolveWildcardOverride(id);
    }

    private _resolveRelative (id: string, importer: string): string | undefined {
        const file = formatPath(ps.join(ps.dirname(importer), id));
        return this._completeOverrideExtension(file, true);
    }

    /**
     * Resolve a wildcard tsconfig `paths` alias (e.g. "@cocos/engine/*": ["*"]) by
     * substituting the captured sub-path into the target template and completing the
     * real file extension. Returns undefined when no rule matches or the target file
     * does not exist, so resolution can fall through.
     */
    private _resolveWildcardOverride (id: string): string | undefined {
        for (const { prefix, suffix, target } of this._wildcardOverrides) {
            if (id.length > prefix.length + suffix.length && id.startsWith(prefix) && id.endsWith(suffix)) {
                const captured = id.slice(prefix.length, id.length - suffix.length);
                const resolved = formatPath(target.replace('*', captured));
                const completed = this._completeOverrideExtension(resolved, true);
                if (completed) {
                    return completed;
                }
            }
        }
        return undefined;
    }

    /**
     * Complete the real file extension for an absolute path.
     * Module override targets in cc.config.json are written extension-less; unlike the
     * js/rollup build, the native ts builder must resolve the extension itself.
     * Returns the input unchanged when no matching file is found (e.g. bare module ids).
     */
    private _completeOverrideExtension (file: string, mustExist = false): string | undefined {
        if (ps.extname(file) && fs.existsSync(file)) {
            return file;
        }
        // resolve extension less
        for (const ext of this._resolveExtension) {
            const fileExt = file + ext;
            const indexExt = formatPath(ps.join(file, 'index')) + ext;
            if (fs.existsSync(fileExt)) {
                return fileExt;
            } else if (fs.existsSync(indexExt)) {
                return indexExt;
            }
        }
        return mustExist ? undefined : file;
    }

    private async _load (id: string): Promise<string | void> {
        for (const p of this._plugins) {
            const loadedCode = await p.load?.(id);
            if (loadedCode) {
                return loadedCode;
            }
        }
        if (fs.existsSync(id)) {
            let code = fs.readFileSync(id, 'utf8');
            if (id.endsWith('.json')) {
                code = `export default ${code};`;
            }
            return code;
        } else if (this._virtualOverrides[id]) {
            return this._virtual2code[id];
        }
    }

    private _getDepIdList (file: string, code: string): string[] {
        let depIdList: string[] = [];
        asserts(!file.includes('\\'), 'We should use posix path');
        for (const ex of this._excludeTransform) {
            if (ex.test(file)) {
                return depIdList;
            }
        }
        // eg. zlib.js dependent on zlib.d.ts
        if (ps.extname(file) === '.js') {
            const dtsFile = toExtensionLess(file) + '.d.ts';
            if (fs.existsSync(dtsFile)) {
                depIdList.push(dtsFile);  // emit the .d.ts file
            }
        }
        const importExportVisitor = (path: ImportTypes): void => {
            // @ts-expect-error TODO: fix type
            const source = path.node.source;
            if (source) {
                const specifier = source.value as string;
                // add dependency
                depIdList.push(specifier);
            }
        };
        const res = babel.parseSync(code, {
            filename: file,
            configFile: false,
            babelrc: false,
            plugins: [
                [pluginSyntaxTS],
                [syntaxDecorators, {
                    version: '2018-09',  // NOTE: only version 2018-09 of decorator proposal can support decorators before export, which we need for tsc compiler
                    decoratorsBeforeExport: true,
                }],
            ]
        });
        babel.traverse(res, {
            ImportDeclaration: importExportVisitor,
            ExportDeclaration: importExportVisitor,
            CallExpression: (path) => {
                if (path.node.callee.type === 'Import') {
                    const arg0 = path.node.arguments[0];
                    if (arg0.type === 'StringLiteral') {
                        depIdList.push(arg0.value);
                    }
                }
            },
            TSImportType: (path) => {
                const specifier = path.node.argument.value;
                depIdList.push(specifier);
            },
        });

        depIdList = depIdList.filter((id, index) => depIdList.indexOf(id) === index);

        return depIdList;
    }

    private async _transform (file: string, code: string): Promise<EngineBuilder.ITransformResult> {
        file = formatPath(file);
        asserts(!file.includes('\\'), 'We should use posix path');
        for (const ex of this._excludeTransform) {
            if (ex.test(file)) {
                return {
                    code,
                };
            }
        }
        let needFieldHelperModule = false;
        const importExportVisitor = (path: ImportTypes): void => {
            // @ts-expect-error TODO: fix type
            const source = path.node.source;
            if (source) {
                const specifier = source.value as string;
                // transform import/export declaration if needed
                const overrideId = this._getOverrideId(specifier, file);
                if (overrideId) {
                    let relativePath = formatPath(ps.relative(ps.dirname(file), overrideId));
                    if (!relativePath.startsWith('.')) {
                        relativePath = './' + relativePath;
                    }
                    if (ps.extname(relativePath) === '.ts') {
                        relativePath = relativePath.slice(0, -3);  // remove '.ts'
                    }
                    
                    traverse(path.node, {
                        StringLiteral (path: babel.NodePath<babel.types.StringLiteral>): void {
                            path.replaceWith(babel.types.stringLiteral(relativePath));
                            path.skip();
                        },
                    }, path.scope);
                }
            }

            type Types = babel.NodePath<babel.types.ExportSpecifier | babel.types.ImportSpecifier>;
            const importExportSpecifier = (path: Types): void => {
                const name = path.node.local.name;
                const alias = this._renameMap[name];
                if (alias) {
                    path.replaceWith(babel.types.exportSpecifier(babel.types.identifier(alias), babel.types.identifier(alias)));
                }
            };

            path.traverse({
                ExportSpecifier: importExportSpecifier,
                ImportSpecifier: importExportSpecifier,
            });
        };
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const self = this;
        const transformResult = babel.transformSync(code, {
            filename: file,
            configFile: false,
            babelrc: false,
            plugins: [
                [pluginSyntaxTS],
                [syntaxDecorators, {
                    version: '2018-09',  // NOTE: only version 2018-09 of decorator proposal can support decorators before export, which we need for tsc compiler
                    decoratorsBeforeExport: true,
                }],
                [
                    (): babel.PluginObj<babel.PluginPass> => {
                        return {
                            name: 'custom-transform',
                            pre (file): void {
                                // eslint-disable-next-line @typescript-eslint/no-this-alias
                                const pluginPass = this;
                                traverse(file.ast, {
                                    ClassProperty (path): void {
                                        const decoratorsPath = path.get('decorators');
                                        if (Array.isArray(decoratorsPath)) {
                                            const propertyValuePath = path.get('value');
                                            const helperIdentifier = self._fieldDecoratorHelper.addHelper(pluginPass.file);
                                            needFieldHelperModule = true;
                                            decoratorsPath.forEach(decPath => {
                                                const expPath = decPath.get('expression');
                                                const type = expPath.node.type;
                                                if (type === 'CallExpression') {
                                                    const decName = (expPath.node.callee as t.Identifier).name;
                                                    const args = expPath.node.arguments;
                                                    decPath.replaceWith(t.decorator(t.callExpression(
                                                        helperIdentifier,
                                                        [
                                                            t.identifier(decName),
                                                            (propertyValuePath.node ?
                                                                t.arrowFunctionExpression([],  propertyValuePath.node) :
                                                                t.nullLiteral()),
                                                            ...args
                                                        ]
                                                    )));
                                                } else if (type === 'Identifier') {
                                                    const decName = expPath.node.name;
                                                    decPath.replaceWith(t.decorator(t.callExpression(
                                                        helperIdentifier,
                                                        [
                                                            t.identifier(decName),
                                                            (propertyValuePath.node ?
                                                                t.arrowFunctionExpression([],  propertyValuePath.node) :
                                                                t.nullLiteral())
                                                        ]
                                                    )));
                                                }
                                            });
                                        }
                                    },
                                });
                            },
                            visitor: {
                                ImportDeclaration: importExportVisitor,
                                ExportDeclaration: importExportVisitor,
                                // TODO: here we rename class Rect and Path
                                CallExpression: (path) => {
                                    if (path.node.callee.type === 'MemberExpression') {
                                        const memberExpressionPath = path.get('callee') as babel.NodePath<t.MemberExpression>;
                                        const objectPath = memberExpressionPath.get('object') as babel.NodePath<t.Identifier>;
                                        const name = objectPath.node.name;
                                        const alias = self._renameMap[name];
                                        if (typeof alias === 'string' && path.node.callee.object.type === 'Identifier') {
                                            objectPath.replaceWith(t.identifier(alias));
                                        }
                                        // TODO: for now, OH doesn't support standard console interface,
                                        // so we need to ignore the type checking for console call expressions.
                                        else if (name === 'console') {
                                            path.node.leadingComments = [{
                                                type: 'CommentLine',
                                                value: ' @ts-ignore',
                                            }];
                                        }
                                    } else if (path.node.callee.type === 'Import') {
                                        // TODO: for now, we transform `import('./xxx/xxx.js')` into `window.__cc_module_context__.import('./xxx/xxx.js')`
                                        // we need to support import(`project://xxx`) in the future.
                                        path.replaceWith(t.callExpression(
                                            t.memberExpression(
                                                t.memberExpression(
                                                    t.identifier('window'),
                                                    t.identifier('__cc_module_context__')
                                                ),
                                                t.identifier('import'),
                                            ),
                                            path.node.arguments,
                                        ));

                                        const arg0 = path.node.arguments[0];
                                        if (arg0.type === 'StringLiteral') {
                                            const specifier = arg0.value;
                                            // transform import/export declaration if needed
                                            const overrideId = this._getOverrideId(specifier, file);
                                            if (overrideId) {
                                                let relativePath = formatPath(ps.relative(ps.dirname(file), overrideId));
                                                if (!relativePath.startsWith('.')) {
                                                    relativePath = './' + relativePath;
                                                }
                                                if (ps.extname(relativePath) === '.ts') {
                                                    relativePath = relativePath.slice(0, -3);  // remove '.ts'
                                                }
                                                
                                                traverse(path.node, {
                                                    StringLiteral (path: babel.NodePath<babel.types.StringLiteral>): void {
                                                        path.replaceWith(babel.types.stringLiteral(relativePath));
                                                        path.skip();
                                                    },
                                                }, path.scope);
                                            }
                                        }
                                    }
                                },
                                TSImportType: (path) => {
                                    const specifier = path.node.argument.value;
                                    // transform import/export declaration if needed
                                    const overrideId = this._getOverrideId(specifier, file);
                                    if (overrideId) {
                                        let relativePath = formatPath(ps.relative(ps.dirname(file), overrideId));
                                        if (!relativePath.startsWith('.')) {
                                            relativePath = './' + relativePath;
                                        }
                                        if (ps.extname(relativePath) === '.ts') {
                                            relativePath = relativePath.slice(0, -3);  // remove '.ts'
                                        }
                                        
                                        traverse(path.node, {
                                            StringLiteral (path: babel.NodePath<babel.types.StringLiteral>): void {
                                                path.replaceWith(babel.types.stringLiteral(relativePath));
                                                path.skip();
                                            },
                                        }, path.scope);
                                    }
                                },
                                ClassDeclaration (path): void {
                                    const idPath = path.get('id');
                                    const name = idPath.node?.name;
                                    if (!name) {
                                        return;
                                    }
                                    const alias = self._renameMap[name];
                                    if (typeof alias === 'string') {
                                        idPath.replaceWith(t.identifier(alias));
                                    }
                                },
                                NewExpression (path): void {
                                    const calleePath = path.get('callee');
                                    // @ts-expect-error TODO: fix type
                                    const name = calleePath.node.name;
                                    if (name) {
                                        const alias = self._renameMap[name];
                                        if (typeof alias === 'string') {
                                            calleePath.replaceWith(t.identifier(alias));
                                        }
                                    }
                                },
                                TSTypeAnnotation (path): void {
                                    // @ts-expect-error TODO: fix type
                                    const typeName = path.node.typeAnnotation.typeName;
                                    const childPath = path.get('typeAnnotation');
                                    if (typeName) {
                                        const name = typeName.name as string;
                                        const alias = self._renameMap[name];
                                        if (typeof alias === 'string') {
                                            path.replaceWith(t.tsTypeAnnotation({
                                                type: 'TSExpressionWithTypeArguments',
                                                expression: t.identifier(alias),
                                            }));
                                        }
                                    } else if (childPath.type === 'TSLiteralType') {
                                        const literalPath = (childPath as babel.NodePath<t.TSLiteralType>).get('literal');
                                        if (literalPath.type === 'TemplateLiteral') {
                                            path.replaceWith(t.tsTypeAnnotation(t.tsStringKeyword()));
                                        }
                                        
                                    }
                                },
                                Identifier (path): void {
                                    const name = path.node.name;
                                    const alias = self._renameMap[name];
                                    if (typeof alias === 'string') {
                                        if (path.parent.type === 'ObjectProperty' || path.parent.type === 'TSPropertySignature') {
                                            if (path.parent.key !== path.node) {
                                                path.replaceWith(t.identifier(alias));
                                            }
                                        } else if (path.parent.type === 'MemberExpression' || path.parent.type === 'OptionalMemberExpression') {
                                            if (path.parent.property !== path.node) {
                                                path.replaceWith(t.identifier(alias));
                                            }
                                        } else if (!(path.parent.type === 'ClassMethod' && (path.parent.kind === 'get' || path.parent.kind === 'set' || path.parent.key === path.node)) 
                                            && path.parent.type !== 'ClassProperty'){
                                            const newIdentifier = t.identifier(alias);
                                            if (path.node.typeAnnotation) {
                                                newIdentifier.typeAnnotation = path.node.typeAnnotation;
                                            }
                                            path.replaceWith(newIdentifier);
                                        }
                                    }
                                },
                            }
                        } as babel.PluginObj;
                    }
                ]
            ],
        });
        if (needFieldHelperModule) {
            await this._handleId(this._fieldDecoratorHelper.getModuleName(), file);
        }
        return {
            code: transformResult?.code!,
        };
    }

    private _buildIndex (): void {
        const { outDir, root } = this._options;
        if (outDir) {
            const indexFile = formatPath(ps.join(outDir, 'index.ts'));
            const ccFile = formatPath(ps.join(outDir, 'cc.ts'));
            const systemCCFile = formatPath(ps.join(outDir, 'system-cc.js'));
            let indexContent = '';
            this._entries.forEach(item => {
                const relative = formatPath(ps.relative(root, toExtensionLess(item)));
                indexContent += `export * from './${relative}';\n`;
            });
            const ccContent = dedent`import * as cc from './index';
            // @ts-ignore
            window.cc_module = cc;`;
            const systemCCContent = dedent`System.register([], function (exports, module) {
                return {
                    execute: function () {
                        window.__cc_module_context__ = module;
            
                        exports(window.cc_module);
                    }
                };
            });
            `;
            fs.outputFileSync(indexFile, indexContent, 'utf8');
            fs.outputFileSync(ccFile, ccContent, 'utf8');
            fs.outputFileSync(systemCCFile, systemCCContent, 'utf8');
        }
    }

    private async _copyTypes (): Promise<void> {
        const { root, outDir } = this._options;
        if (!outDir) {
            return;
        }
        let dtsFiles: string[];
        try {
            const ccAmbientTypesQuery = await this._requireEngineModules('@types/cc-ambient-types/query') as { getDtsFiles():string[] };
            dtsFiles = ccAmbientTypesQuery.getDtsFiles();
        } catch (e) {
            // NOTE: if failed to resolve '@types/cc-ambient-types', we use the legacy way to copy dts files.
            dtsFiles = glob.sync(formatPath(ps.join(root, './@types/**/*.d.ts')));
            const externalDtsFiles = glob.sync(formatPath(ps.join(root, './native/external/**/*.d.ts')));
            dtsFiles = dtsFiles.concat(externalDtsFiles);
        }
        for (const file of dtsFiles) {
            const code = fs.readFileSync(file, 'utf8');
            const relativePath = ps.relative(root, file);
            const targetPath = formatPath(ps.join(outDir, relativePath));
            fs.outputFileSync(targetPath, code, 'utf8');
        }
        // copy lib.dom.d.ts
        // we use 4.2 version of typescript
        const originalDomDts = formatPath(ps.join(__dirname, '../../../../static/lib.dom.d.ts'));
        const targetDomDts = formatPath(ps.join(outDir, '@types/lib.dom.d.ts'));
        const code = fs.readFileSync(originalDomDts, 'utf8');
        fs.outputFileSync(targetDomDts, code, 'utf8');
    }

    private async _requireEngineModules (moduleName: string): Promise<unknown> {
        const resolvedPath = await this._moduleQuery.resolveExport(moduleName);
        if (!resolvedPath) {
            throw new Error(`Can't resolve engine module: ${moduleName}.`);
        }
        return require(resolvedPath);
    }
}