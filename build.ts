#!/usr/bin/env node
import { build, context, type BuildOptions, type PluginBuild } from 'esbuild';
import * as io from 'ioium/node';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer, request } from 'node:http';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path/posix';
import { parseArgs, promisify } from 'node:util';
import makeIndex from '@zenfs/devel/make_index';
import build_data from './build.json' with { type: 'json' };
import binaryen from './node_modules/binaryen/package.json' with { type: 'json' };

const {
	values: { port, verbose, help },
	positionals: [command = 'build', ...names],
} = parseArgs({
	options: {
		port: { short: 'p', type: 'string', default: '8000' },
		verbose: { short: 'v', type: 'boolean', default: false },
		help: { short: 'h', type: 'boolean', default: false },
	},
	allowPositionals: true,
});

if (help) {
	console.log(`Usage: node build.ts [command] [options]

Commands:
  build               Build everything into build/, which is the default
  watch               Build again when something changes
  dev                 Do that and start a server
  programs [name...]  Only build and convert programs

Options:
  -p, --port <port>   What the server listens on, 8000 by default
  -v, --verbose       Show the output of every command, instead of the end of it when one fails
  -h, --help          Show this`);
	process.exit();
}

const outdir = 'build';

interface Source {
	name: string;
	url: string;
	sha256: string;
}

/** A program that is built from source, which has to use `configure` */
interface Program extends Source {
	/** Files that are numbered from 1 with three digits at the end of `url` */
	patches?: { url: string; count: number; sha256: string };
	configure: string[];
	/** What `configure` would find out by running programs */
	environment?: Record<string, string>;
	make?: string[];
	/** Where the program is after building it */
	output: string;
	/** A file with the names in quotes that the program should have links from */
	links?: string;
	/** What to do before Asyncify */
	passes?: string[];
}

const { musl, toolchain, precompiled } = build_data;
const built_programs: Record<string, Program> = build_data.programs;

function digest(...parts: (string | Uint8Array)[]): string {
	const hash = createHash('sha256');
	for (const part of parts) hash.update(part);
	return hash.digest('hex');
}

/** Everything that programs are built with, which stays there to be used again */
const build_root = resolve('tmp/programs');
const build_log = join(build_root, 'build.log');
const sysroot = join(build_root, 'sysroot');

const target = 'wasm32-unknown-linux-muslwali';

const compiler_options = `--no-default-config --target=${target} -pthread -matomics -mbulk-memory`;
const linker_options = '-Wl,--shared-memory,--export-memory,--max-memory=2147483648,-z,stack-size=1048576';
const musl_options = { ARCH: 'wasm32', SHARED_LIBS: '', CPPFLAGS: '-D__wali_printscan_enable_long_double' };

/** Run a command that has a lot of output */
async function run(cwd: string, command: string, args: string[], environment?: Record<string, string>): Promise<void> {
	const log = fs.openSync(build_log, 'a');
	const start = fs.fstatSync(log).size;

	try {
		const output = verbose ? 'inherit' : log;
		const child = spawn(command, args, { cwd, env: { ...process.env, ...environment }, stdio: ['ignore', output, output] });
		const [code] = await once(child, 'close');
		if (!code) return;

		const text = fs.readFileSync(build_log).subarray(start).toString().slice(-3000);
		throw new Error(`${command} failed${text && `, see ${build_log}:\n${text}`}`);
	} finally {
		fs.closeSync(log);
	}
}

/** Say what is going on, without mixing that with the output of commands */
async function step<T>(label: string, action: () => Promise<T>): Promise<T> {
	if (!verbose) return io.track(label, action());
	io.info(label);
	return await action();
}

/** Download the parts of a file, unless it is already there */
async function download(name: string, urls: string[], sha256: string, path: string): Promise<void> {
	if (fs.existsSync(path)) return;

	await step('Downloading ' + name, async () => {
		const parts = await Promise.all(
			urls.map(async url => {
				const response = await fetch(url);
				if (!response.ok) throw new Error(`${url} gave ${response.status} ${response.statusText}`);
				return await response.bytes();
			})
		);

		const data = Buffer.concat(parts);
		const actual = digest(data);
		if (actual != sha256) throw new Error(`Expected ${name} to have the sha256 ${sha256}, not ${actual}`);
		fs.writeFileSync(path, data);
	});
}

/** Get a new copy of some sources @returns where they are */
async function unpack({ name, url, sha256 }: Source): Promise<string> {
	const archive = join(build_root, basename(url));
	await download(name, [url], sha256, archive);

	const directory = join(build_root, name);
	await step('Unpacking ' + name, async () => {
		fs.rmSync(directory, { recursive: true, force: true });
		await run(build_root, 'tar', ['xf', archive]);
	});
	return directory;
}

/** A script that compiles for the right target, and only has options for the linker when it links */
function compiler_script(clang: string): string {
	return `#!/bin/sh
link="-L${sysroot}/lib ${linker_options}"
for argument; do
	shift
	case "$argument" in
		-c|-E|-S|-fsyntax-only) link= ;;
		-Wl,--start-group|-Wl,--end-group) continue ;;
	esac
	set -- "$@" "$argument"
done
exec "${clang}" ${compiler_options} --sysroot="${sysroot}" -idirafter "${build_root}/headers" $link "$@"
`;
}

async function buildToolchain(): Promise<void> {
	const tools = join(build_root, 'toolchain');
	fs.writeFileSync(join(build_root, 'cc'), compiler_script(tools + '/clang'), { mode: 0o755 });
	if (fs.existsSync(tools)) return;

	const directory = await unpack(toolchain);
	const [runtime] = fs.globSync(join(directory, 'lib/clang/*/lib'));
	fs.symlinkSync('wasm32-unknown-wasip1-threads', join(runtime, target));

	// The headers of the kernel, without the ones of the host's C library
	const asm = ['/usr/include/asm', ...fs.globSync('/usr/include/*-linux-gnu/asm')].find(path => fs.existsSync(path));
	if (!asm) throw new Error('The Linux headers are missing');
	const headers = join(build_root, 'headers');
	fs.rmSync(headers, { recursive: true, force: true });
	fs.mkdirSync(headers);
	for (const [name, path] of Object.entries({ linux: '/usr/include/linux', 'asm-generic': '/usr/include/asm-generic', asm })) fs.symlinkSync(path, join(headers, name));

	fs.symlinkSync(join(directory, 'bin'), tools);
}

async function buildMusl(): Promise<void> {
	const built = join(sysroot, 'commit');
	if (fs.existsSync(built) && fs.readFileSync(built, 'utf8') == musl.commit) return;

	const directory = join(build_root, 'musl');
	await step('Cloning musl', async () => {
		fs.rmSync(directory, { recursive: true, force: true });
		await run(build_root, 'git', ['init', '-q', directory]);
		await run(directory, 'git', ['fetch', '-q', '--depth', '1', musl.url, musl.commit]);
		await run(directory, 'git', ['checkout', '-q', 'FETCH_HEAD']);
	});

	const tools = join(build_root, 'toolchain');
	const options = {
		...musl_options,
		CC: tools + '/clang --no-default-config',
		AR: tools + '/llvm-ar',
		RANLIB: tools + '/llvm-ranlib',
		prefix: sysroot,
		bindir: sysroot + '/bin',
	};
	const lines = Object.entries(options).map(([name, value]) => `${name} = ${value}\n`);
	fs.writeFileSync(join(directory, 'config.mak'), lines.join(''));

	await step('Building musl', async () => {
		fs.rmSync(sysroot, { recursive: true, force: true });
		await run(directory, 'make', ['-j' + availableParallelism(), 'install']);
	});

	// Where clang looks for them
	const objects = join(sysroot, 'lib/wasm32-linux-muslwali');
	fs.mkdirSync(objects);
	for (const name of fs.globSync('*.o', { cwd: join(sysroot, 'lib') })) fs.copyFileSync(join(sysroot, 'lib', name), join(objects, name));
	fs.writeFileSync(built, musl.commit);
}

/** @returns where the program is, before it is converted */
async function buildProgram(program: Program): Promise<string> {
	const { name, patches, configure, environment, make = [], output } = program;
	const source = await unpack(program);

	if (patches) {
		const file = join(build_root, `${name}-patches-${patches.count}`);
		const urls = Array.from({ length: patches.count }, (_, i) => patches.url + String(i + 1).padStart(3, '0'));
		await download(`patches for ${name}`, urls, patches.sha256, file);
		await step('Patching ' + name, () => run(source, 'patch', ['--silent', '--strip=0', '--input', file]));
	}

	const directory = join(source, 'build');
	fs.mkdirSync(directory);

	const options = [
		...['--host=wasm32-unknown-linux-musl', '--disable-nls', `CC=${build_root}/cc`],
		...[`AR=${build_root}/toolchain/llvm-ar`, `RANLIB=${build_root}/toolchain/llvm-ranlib`],
		...configure,
	];
	await step('Configuring ' + name, () => run(directory, '../configure', options, environment));
	await step('Building ' + name, () => run(directory, 'make', ['-j' + availableParallelism(), ...make], environment));
	return join(directory, output);
}

/** Everything the programs use, since `--all-features` includes some that browsers don't have */
const wasm_features = ['threads', 'bulk-memory', 'mutable-globals', 'sign-ext', 'nontrapping-float-to-int'].map(name => '--enable-' + name);

/** Makes `fork` and `setjmp` work, by letting programs leave their call stack and come back to it */
const asyncify = ['--asyncify', '--pass-arg=asyncify-imports@wali.SYS_fork,wali.SYS_clone,wali.SYS_clone3,wali.setjmp,wali.sigsetjmp'];

/** Signal handlers look unused, since nothing in the program calls them */
const keep_handlers = '--skip-pass=remove-unused-module-elements';

const cache = 'tmp/wali';

function wasm_opt_arguments(passes: string[] = []): string[] {
	// Asyncify is a lot slower when the program isn't optimized before it
	return [...wasm_features, keep_handlers, ...passes, '-O2', ...asyncify, '-O2'];
}

/** Where a converted program goes. The digest changes along with anything that it is made from. */
function converted_path(name: string, source: string, passes?: string[]): string {
	return join(cache, `${name}-${digest(source, binaryen.version, ...wasm_opt_arguments(passes))}.wasm`);
}

interface Conversion {
	name: string;
	passes?: string[];
	original: string;
	converted: string;
}

/** Convert a program with Binaryen, which can take more than a minute */
async function convertProgram({ passes, original, converted }: Conversion): Promise<io.jobs.JobResult> {
	const unfinished = converted + '.unfinished';
	try {
		await promisify(execFile)('node_modules/.bin/wasm-opt', [...wasm_opt_arguments(passes), original, '-o', unfinished]);
	} catch (error) {
		return { status: 'failed', text: io.errorText(error) };
	}
	fs.renameSync(unfinished, converted);
	return { status: 'succeeded', text: `${(fs.statSync(converted).size / 1048576).toFixed(1)} MB` };
}

/**
 * Get programs that are ready to run. What isn't in the cache yet is built one after the other, since they share a C library.
 * @returns where they are, by name
 */
async function getPrograms(names: string[]): Promise<Map<string, string>> {
	const unknown = names.find(name => !(name in built_programs) && !(name in precompiled.programs));
	if (unknown) throw new Error('Unknown program: ' + unknown);

	fs.mkdirSync(cache, { recursive: true });
	fs.mkdirSync(build_root, { recursive: true });
	fs.rmSync(build_log, { force: true });

	const programs = new Map<string, string>();
	const conversions: Conversion[] = [];

	for (const name of names) {
		if (!(name in built_programs)) continue;
		const program = built_programs[name];
		const { passes, links } = program;
		const source = JSON.stringify([musl.commit, toolchain.sha256, compiler_options, linker_options, musl_options, program]);
		const converted = converted_path(name, source, passes);
		programs.set(name, converted);
		if (fs.existsSync(converted)) continue;

		await buildToolchain();
		await buildMusl();
		conversions.push({ name, passes, original: await buildProgram(program), converted });

		if (!links) continue;
		const quoted = fs.readFileSync(join(build_root, program.name, 'build', links), 'utf8').matchAll(/"([^"]+)"/g);
		const targets = Array.from(quoted, ([, link]) => link).filter(link => link != name);
		fs.writeFileSync(converted + '.links', targets.join('\n'));
	}

	for (const [name, { path, sha256 }] of Object.entries(precompiled.programs)) {
		if (!names.includes(name)) continue;
		const converted = converted_path(name, sha256);
		programs.set(name, converted);
		if (fs.existsSync(converted)) continue;

		const original = join(build_root, name + '.wasm');
		await download(name, [precompiled.url + path], sha256, original);
		conversions.push({ name, original, converted });
	}

	if (conversions.length) {
		const { failed } = await io.jobs.runWithData(
			{ concurrency: availableParallelism(), jobStartText: 'converting', name: ({ name }: Conversion) => name, run: convertProgram },
			conversions
		);
		if (failed) throw new Error('Some programs could not be converted');
	}

	return programs;
}

const all_programs = [...Object.keys(built_programs), ...Object.keys(precompiled.programs)];

async function installPrograms(into: string = 'system/bin'): Promise<void> {
	const programs = await getPrograms(all_programs);
	fs.rmSync(into, { recursive: true, force: true });
	fs.mkdirSync(into, { recursive: true });

	for (const [name, converted] of programs) {
		const path = join(into, name);
		fs.copyFileSync(converted, path);
		fs.chmodSync(path, 0o755);

		if (!fs.existsSync(converted + '.links')) continue;
		for (const link of fs.readFileSync(converted + '.links', 'utf8').split('\n')) fs.symlinkSync(name, join(into, link));
	}

	fs.symlinkSync('bash', join(into, 'sh'));
}

/**
 * `/etc/os-release`, generated so the version in it is the kernel emulation that is actually installed.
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

					await installPrograms();
					if (fs.existsSync('system')) fs.cpSync('system', 'build/system', { recursive: true, verbatimSymlinks: true });

					writeOsRelease(outdir + '/system/etc/os-release');

					writeIndex();
				});
			},
		},
	],
};

switch (command) {
	case 'programs':
		await getPrograms(names.length ? names : all_programs).catch(io.exit);
		break;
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

		server.listen(Number(port));
		await once(server, 'listening');
		console.log(`Development server started: http://localhost:${port}`);
		break;
	}
	case 'build':
		await build(config);
		break;
	default:
		io.exit('Unknown command: ' + command);
}
