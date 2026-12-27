#!/usr/bin/env node
import { build, context, type BuildOptions, type PluginBuild } from 'esbuild';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path/posix';
import { parseArgs, promisify } from 'node:util';
import makeIndex from '@zenfs/devel/make_index';
import binaryen from './node_modules/binaryen/package.json' with { type: 'json' };
import wali_precompiled from './wali_precomiled.json' with { type: 'json' };

const {
	values: { mode = 'build', port = '8000' },
	positionals: [command],
} = parseArgs({
	options: {
		mode: { short: 'm', type: 'string', default: 'build' },
		port: { short: 'p', type: 'string', default: '8000' },
	},
	strict: false,
	allowPositionals: true,
});

const outdir = 'build';

const devPort = Number(port) || 8000;

function digest(...parts: (string | Uint8Array)[]): string {
	const hash = createHash('sha256');
	for (const part of parts) hash.update(part);
	return hash.digest('hex');
}

/** Everything the programs use, since `--all-features` includes some that browsers don't have */
const wasm_features = ['threads', 'bulk-memory', 'mutable-globals', 'sign-ext', 'nontrapping-float-to-int'].map(name => '--enable-' + name);

/** Makes `fork` and `setjmp` work, by letting programs leave their call stack and come back to it */
const asyncify = ['--asyncify', '--pass-arg=asyncify-imports@wali.SYS_fork,wali.SYS_clone,wali.SYS_clone3,wali.setjmp,wali.sigsetjmp'];

/** Signal handlers look unused, since nothing in the program calls them */
const keep_handlers = '--skip-pass=remove-unused-module-elements';

const cache = 'tmp/wali';

/** What is built from source, by `programs/build.sh` */
const built_programs = [
	// Bash calls functions through pointers of other types
	{ name: 'bash', passes: ['--fpcast-emu'] },
	{ name: 'coreutils', passes: [] },
];

const source_digest = digest(
	...fs
		.globSync('programs/**/*.{sh,patch}')
		.sort()
		.map(path => fs.readFileSync(path))
);

/** Where a converted program goes. The digest changes along with anything that it is made from. */
function converted_path(name: string, passes: string[], source: string): string {
	return join(cache, `${name}-${digest(source, binaryen.version, ...wasm_opt_arguments(passes))}.wasm`);
}

function wasm_opt_arguments(passes: string[]): string[] {
	// Asyncify is a lot slower when the program isn't optimized before it
	return [...wasm_features, keep_handlers, ...passes, '-O2', ...asyncify, '-O2'];
}

/** Convert a program with Binaryen, which can take more than a minute */
async function convertProgram(name: string, passes: string[], original: string, converted: string): Promise<void> {
	console.log('converting', name);
	const start = Date.now();
	const unfinished = converted + '.unfinished';
	await promisify(execFile)('node_modules/.bin/wasm-opt', [...wasm_opt_arguments(passes), original, '-o', unfinished]);
	fs.renameSync(unfinished, converted);
	console.log(`converted ${name} in ${Math.round((Date.now() - start) / 1000)} s (${(fs.statSync(converted).size / 1048576).toFixed(1)} MB)`);
}

/** @returns where the result is */
async function getPrecompiledProgram({ name, path, sha256 }: (typeof wali_precompiled.programs)[number]): Promise<string> {
	const converted = converted_path(name, [], sha256);
	if (fs.existsSync(converted)) return converted;

	const url = `https://raw.githubusercontent.com/Wasm-Thin-Kernel-Interfaces/WALI/${wali_precompiled.ref}/${path}`;
	console.log('downloading precompiled', name);

	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url} gave ${response.status} ${response.statusText}`);

	const data = await response.bytes();
	const got = digest(data);
	if (got != sha256) throw new Error(`expected sha256 ${sha256}, got ${got}`);

	const original = join(cache, name + '.wasm');
	fs.writeFileSync(original, data);
	await convertProgram(name, [], original, converted);
	fs.rmSync(original);
	return converted;
}

/** Build the programs that aren't in the cache yet, one after the other since they share a C library */
async function buildPrograms(): Promise<string[]> {
	const directory = 'tmp/programs';
	const programs = built_programs.map(({ name, passes }) => ({ name, passes, converted: converted_path(name, passes, source_digest) }));
	const missing = programs.filter(({ converted }) => !fs.existsSync(converted));

	if (missing.length) {
		const names = missing.map(({ name }) => name);
		console.log('building', names.join(', '));
		const log = fs.openSync('tmp/programs.log', 'w');
		const { status } = spawnSync('programs/build.sh', [directory, ...names], { stdio: ['ignore', log, log] });
		fs.closeSync(log);
		if (status) throw new Error(`programs/build.sh failed, see tmp/programs.log:\n${fs.readFileSync('tmp/programs.log', 'utf8').slice(-2000)}`);
	}

	await Promise.all(
		missing.map(async ({ name, passes, converted }) => {
			const links = join(directory, name + '.links');
			if (fs.existsSync(links)) fs.copyFileSync(links, converted + '.links');
			await convertProgram(name, passes, join(directory, name + '.wasm'), converted);
		})
	);

	return programs.map(({ converted }) => converted);
}

async function getPrograms(into: string = 'system/bin'): Promise<void> {
	fs.mkdirSync(cache, { recursive: true });
	fs.rmSync(into, { recursive: true, force: true });
	fs.mkdirSync(into, { recursive: true });

	const built = await buildPrograms();
	const precompiled = await Promise.all(wali_precompiled.programs.map(getPrecompiledProgram));

	for (const [i, { name }] of [...built_programs, ...wali_precompiled.programs].entries()) {
		const converted = [...built, ...precompiled][i];
		const target = join(into, name);
		fs.copyFileSync(converted, target);
		fs.chmodSync(target, 0o755);

		if (!fs.existsSync(converted + '.links')) continue;
		for (const link of fs
			.readFileSync(converted + '.links', 'utf8')
			.trim()
			.split('\n'))
			fs.symlinkSync(name, join(into, link));
	}

	fs.symlinkSync('bash', join(into, 'sh'));
}

/**
 * `/etc/os-release`, generated so the version in it is the kernel emulation that is actually
 * installed — a static file would go stale the moment `@zenfs/linux` is updated.
 */
function writeOsRelease(target: string): void {
	const { version } = JSON.parse(fs.readFileSync('node_modules/@zenfs/linux/package.json', 'utf8')) as { version: string };

	fs.mkdirSync(join(target, '..'), { recursive: true });
	fs.writeFileSync(
		target,
		[
			'NAME="ZenFS Playground"',
			'ID=zenfs',
			`VERSION="${version}"`,
			`VERSION_ID=${version}`,
			`PRETTY_NAME="ZenFS Playground ${version}"`,
			'ANSI_COLOR="0;36"',
			'HOME_URL="https://zenfs.dev"',
			'DOCUMENTATION_URL="https://zenfs.dev/linux"',
			'SUPPORT_URL="https://github.com/zen-fs/core/discussions"',
			'BUG_REPORT_URL="https://github.com/zen-fs/core/issues"',
		].join('\n') + '\n'
	);
}

/** The index of the files in the system, all of which are root's no matter who built them */
function writeIndex(): void {
	const index = makeIndex(outdir + '/system');

	for (const [path, stats] of Object.entries(index.entries)) {
		stats.uid = stats.gid = 0;

		// Web servers send what a link points to, so where it points has to be in a file
		const file = outdir + '/system' + path;
		if (!fs.lstatSync(file).isSymbolicLink()) continue;
		const target = fs.readlinkSync(file);
		fs.rmSync(file);
		fs.writeFileSync(file, target);
	}

	fs.writeFileSync(outdir + '/index.json', JSON.stringify(index));
}

if (command === 'get-wasm') {
	await getPrograms();
	process.exit(0);
}

const isolation = {
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Embedder-Policy': 'require-corp',
};

if (!fs.existsSync('build')) {
	fs.mkdirSync('build');
}

fs.writeFileSync('build/CNAME', 'playground.zenfs.dev');

const singletons = ['@zenfs/core', '@zenfs/streams', 'memium', 'kerium', 'utilium'];

const dedupe: NonNullable<BuildOptions['plugins']>[number] = {
	name: 'dedupe',
	setup(build: PluginBuild) {
		const filter = new RegExp(`^(${singletons.map(name => name.replace('/', '\\/')).join('|')})(\\/.*)?$`);

		build.onResolve({ filter }, async args => {
			if (args.pluginData === dedupe) return null;

			const resolved = await build.resolve(args.path, {
				kind: args.kind,
				resolveDir: import.meta.dirname,
				pluginData: dedupe,
			});

			return resolved.errors.length ? null : resolved;
		});
	},
};

const shared_config: BuildOptions = {
	target: 'esnext',
	keepNames: true,
	bundle: true,
	format: 'esm',
	platform: 'browser',
	plugins: [dedupe],
};

const bin_config: BuildOptions = {
	...shared_config,
	outdir: outdir + '/system/bin',
	packages: 'external',
	entryPoints: ['src/bin/*.ts'],
};

const interpreter_config: BuildOptions = {
	...shared_config,
	outdir: outdir + '/system/bin',
	define: { process: '{ "env": {} }' },
	entryPoints: [{ in: 'src/lib/node/main.ts', out: 'node' }],
};

const config: BuildOptions = {
	...shared_config,
	entryPoints: [
		{ in: 'src/index.ts', out: 'index' },
		{ in: 'src/index.html', out: 'index' },
		{ in: 'src/styles.css', out: 'styles' },
		{ in: '@zenfs/linux/arch/wasm32/wasm_entry', out: 'wasm_entry' },
		{ in: '@zenfs/linux/sound/webaudio/pcm_worklet', out: 'pcm_worklet' },
	],
	outdir,
	loader: { '.html': 'copy' },
	sourcemap: true,
	logOverride: { 'direct-eval': 'info' },
	define: { process: '{ "env": {} }' },
	plugins: [
		dedupe,
		{
			name: 'build-system',
			setup({ onStart }: PluginBuild): void | Promise<void> {
				onStart(async () => {
					fs.rmSync(bin_config.outdir!, { recursive: true, force: true });

					await build(bin_config);
					for (const file of fs.readdirSync(bin_config.outdir!)) {
						if (!file.endsWith('.js')) continue;
						const p = join(bin_config.outdir!, file);
						fs.chmodSync(p, fs.statSync(p).mode | 0o1111);
						fs.renameSync(p, p.slice(0, -3));
					}
					await build(interpreter_config);
					const node = join(interpreter_config.outdir!, 'node');
					fs.chmodSync(node + '.js', 0o755);
					fs.renameSync(node + '.js', node);

					await getPrograms();
					if (fs.existsSync('system')) fs.cpSync('system', 'build/system', { recursive: true, verbatimSymlinks: true });

					writeOsRelease(outdir + '/system/etc/os-release');

					writeIndex();
				});
			},
		},
	],
};

switch (mode) {
	case 'watch': {
		const ctx = await context(config);
		console.log('Watching for changes...');
		await ctx.watch();
		break;
	}
	case 'dev': {
		const ctx = await context(config);
		await ctx.watch();

		// esbuild's server can't add headers, so it serves to a proxy that does
		const upstream = await ctx.serve({ servedir: outdir, host: '127.0.0.1', port: 0 });

		const server = createServer((req, res) => {
			const proxied = request({ host: '127.0.0.1', port: upstream.port, path: req.url, method: req.method, headers: req.headers }, from => {
				res.writeHead(from.statusCode ?? 500, { ...from.headers, ...isolation });
				from.pipe(res, { end: true });
			});

			req.pipe(proxied, { end: true });
		});

		await new Promise<void>(resolve => server.listen(devPort, resolve));
		console.log(`Development server started: http://localhost:${devPort}`);
		break;
	}
	case 'build':
	default:
		await build(config);
}
