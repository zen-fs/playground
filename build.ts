#!/usr/bin/env node
import { build, context, type BuildOptions, type PluginBuild } from 'esbuild';
import { execFile, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path/posix';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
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
const asyncify = ['--asyncify', '--pass-arg=asyncify-imports@wali.SYS_fork,wali.setjmp,wali.sigsetjmp'];

/** Signal handlers look unused, since nothing in the program calls them */
const keep_handlers = '--skip-pass=remove-unused-module-elements';

const cache = 'tmp/wali';

/**
 * Download a program and convert it with Binaryen, which can take more than a minute.
 * @returns where the result is
 */
async function getPrecompiledProgram({ name, path, sha256, passes = [] }: (typeof wali_precompiled.programs)[number]): Promise<string> {
	// Asyncify is a lot slower when the program isn't optimized before it
	const args = [...wasm_features, keep_handlers, ...passes, '-O2', ...asyncify, '-O2'];
	const converted = join(cache, `${name}-${digest(sha256, binaryen.version, ...args)}.wasm`);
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

	console.log('converting', name);
	const start = Date.now();
	const unfinished = converted + '.unfinished';
	await promisify(execFile)('node_modules/.bin/wasm-opt', [...args, original, '-o', unfinished]);
	fs.renameSync(unfinished, converted);
	fs.rmSync(original);
	console.log(`converted ${name} in ${Math.round((Date.now() - start) / 1000)} s (${(fs.statSync(converted).size / 1048576).toFixed(1)} MB)`);

	return converted;
}

async function getPrecompiledPrograms(into: string = 'system/bin'): Promise<void> {
	fs.mkdirSync(cache, { recursive: true });
	fs.mkdirSync(into, { recursive: true });

	const programs = await Promise.all(wali_precompiled.programs.map(getPrecompiledProgram));

	for (const [i, { name }] of wali_precompiled.programs.entries()) {
		fs.copyFileSync(programs[i], join(into, name));
		fs.chmodSync(join(into, name), 0o755);
	}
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

if (command === 'get-wasm') {
	await getPrecompiledPrograms();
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

const lib_config: BuildOptions = {
	...shared_config,
	outdir: outdir + '/system/lib',
	splitting: true,
	entryPoints: [{ in: fileURLToPath(import.meta.resolve('utilium/shell')), out: 'utilium/shell' }],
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
		// The kernel starts threads with this, and looks for it next to the script it is in
		{ in: '@zenfs/linux/arch/wasm32/wasm_entry', out: 'wasm_entry' },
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
					fs.rmSync(lib_config.outdir!, { recursive: true, force: true });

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

					await build(lib_config);

					await getPrecompiledPrograms();
					if (fs.existsSync('system')) fs.cpSync('system', 'build/system', { recursive: true });

					writeOsRelease(outdir + '/system/etc/os-release');

					execSync('npx -s make-index build/system -o build/index.json -q', { stdio: 'inherit' });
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
