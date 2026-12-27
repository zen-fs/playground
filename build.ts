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
import { gzipSync } from 'node:zlib';
import type { SystemArchives } from './src/system.js';
import build_data from './build.json' with { type: 'json' };
import binaryen from './node_modules/binaryen/package.json' with { type: 'json' };

const {
	values: { port, verbose, help, systemd: with_systemd },
	positionals: [command = 'build', ...names],
} = parseArgs({
	options: {
		port: { short: 'p', type: 'string', default: '8000' },
		verbose: { short: 'v', type: 'boolean', default: false },
		help: { short: 'h', type: 'boolean', default: false },
		systemd: { type: 'boolean', default: true },
	},
	allowNegative: true,
	allowPositionals: true,
});

if (help) {
	console.log(`Usage: node build.ts [command] [options]

Commands:
  build               Build everything into build/, which is the default
  watch               Build again when something changes
  dev                 Do that and start a server
  programs [name...]  Only build and convert programs
  systemd             Only build systemd, which needs meson, ninja, gperf and Jinja

Options:
  -p, --port <port>   What the server listens on, 8000 by default
  -v, --verbose       Show the output of every command, instead of the end of it when one fails
      --no-systemd    Leave systemd out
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
}

/** Something that is built with meson, either from an archive or a Git repository */
type Project = { name: string; url: string; options: string[] } & ({ sha256: string } | { commit: string });

const { musl, toolchain, precompiled, systemd } = build_data;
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

/** The C library, which the dynamic linker is a part of */
const libc_name = 'libc.so';
const libc_path = join(sysroot, 'lib', libc_name);

const target = 'wasm32-unknown-linux-muslwali';

const compiler_options = `--no-default-config --target=${target} -pthread -matomics -mbulk-memory -fPIC -fvisibility=default`;
const linker_options = {
	all: '-Wl,--shared-memory,--max-memory=2147483648',
	static: '-Wl,--export-memory,-z,stack-size=1048576',
	dynamic: `-nostartfiles ${sysroot}/lib/Scrt1.o -Wl,-pie,-Bdynamic,--import-memory,--no-shlib-sigcheck,--export-dynamic`,
	shared: '-nostartfiles -Wl,--no-entry,--import-memory,--no-shlib-sigcheck,--export-dynamic,--export-if-defined=__wasm_call_ctors,--unresolved-symbols=import-dynamic',
};
const musl_options = { ARCH: 'wasm32', CPPFLAGS: '-D__wali_printscan_enable_long_double', CFLAGS_AUTO: '-O3 -w' };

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

/** A script that compiles for the right target. It links with shared libraries by default, and only has options for the linker when it links. */
function compiler_script(clang: string): string {
	return `#!/bin/sh
all="-L${sysroot}/lib ${linker_options.all}"
link="$all ${linker_options.dynamic}"
for argument; do
	shift
	case "$argument" in
		-c|-E|-S|-fsyntax-only) all= link= ;;
		-shared) link="$all ${linker_options.shared}" ;;
		-static) link="$all ${linker_options.static}" ;;
		-Wl,-rpath,*) argument=-Wl,--rpath=\${argument#-Wl,-rpath,} ;;
		-Wl,-soname,*) argument=-Wl,--soname=\${argument#-Wl,-soname,} ;;
		-Wl,--start-group|-Wl,--end-group|-Wl,--version-script=*|-Wl,-rpath-link,*) continue ;;
	esac
	set -- "$@" "$argument"
done
exec "${clang}" ${compiler_options} --sysroot="${sysroot}" -idirafter "${build_root}/headers" $link "$@"
`;
}

async function buildToolchain(): Promise<void> {
	const tools = join(build_root, 'toolchain');
	fs.writeFileSync(join(build_root, 'cc'), compiler_script(tools + '/clang'), { mode: 0o755 });
	// The headers of the kernel, without the ones of the host's C library
	const asm = ['/usr/include/asm', ...fs.globSync('/usr/include/*-linux-gnu/asm')].find(path => fs.existsSync(path));
	if (!asm) throw new Error('The Linux headers are missing');
	const headers = join(build_root, 'headers');
	fs.rmSync(headers, { recursive: true, force: true });
	fs.mkdirSync(headers);
	for (const path of [asm, ...['linux', 'asm-generic', 'mtd'].map(name => '/usr/include/' + name)]) fs.symlinkSync(path, join(headers, basename(path)));

	if (fs.existsSync(tools)) return;

	const directory = await unpack(toolchain);
	const [runtime] = fs.globSync(join(directory, 'lib/clang/*/lib'));
	fs.symlinkSync('wasm32-unknown-wasip1-threads', join(runtime, target));

	fs.symlinkSync(join(directory, 'bin'), tools);
}

/** Get a new copy of a commit @returns where it is */
async function clone(name: string, url: string, commit: string): Promise<string> {
	const directory = join(build_root, name);
	await step('Cloning ' + name, async () => {
		fs.rmSync(directory, { recursive: true, force: true });
		await run(build_root, 'git', ['init', '-q', directory]);
		await run(directory, 'git', ['fetch', '-q', '--depth', '1', url, commit]);
		await run(directory, 'git', ['checkout', '-q', 'FETCH_HEAD']);
	});
	return directory;
}

async function buildMusl(): Promise<void> {
	const built = join(sysroot, 'commit');
	if (fs.existsSync(built) && fs.readFileSync(built, 'utf8') == musl.commit) return;

	const directory = join(build_root, 'musl');
	await clone('musl', musl.url, musl.commit);

	const tools = join(build_root, 'toolchain');
	const options = {
		...musl_options,
		CC: tools + '/clang --no-default-config',
		AR: tools + '/llvm-ar',
		RANLIB: tools + '/llvm-ranlib',
		NM: tools + '/llvm-nm',
		LIBCC: fs.globSync(join(fs.realpathSync(tools), '../lib/clang/*/lib', target, 'libclang_rt.builtins.a'))[0],
		// Paths in the system, since programs have the one of the dynamic linker in them
		prefix: '',
		bindir: '/bin',
		syslibdir: '/lib',
		DESTDIR: sysroot,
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

/** What can take a program off of its call stack, which is how `fork` and `setjmp` work */
const suspending_calls = ['SYS_fork', 'SYS_clone', 'SYS_clone3', 'setjmp', 'sigsetjmp'].map(name => 'wali.' + name);

/** Signal handlers look unused, since nothing in the program calls them */
const keep_handlers = '--skip-pass=remove-unused-module-elements';

const cache = 'tmp/wali';

/** Everything with the same C library needs the same options, since they can call each other through pointers */
function wasm_opt_arguments(is_linked: boolean, suspending: string[]): string[] {
	const passes = is_linked ? ['--fpcast-emu'] : [];
	const asyncify = ['--asyncify', '--pass-arg=asyncify-imports@' + suspending.join(',')];
	if (is_linked) asyncify.push('--pass-arg=asyncify-import-globals');

	// Asyncify is a lot slower when the program isn't optimized before it
	return [...wasm_features, keep_handlers, ...passes, '-O2', ...asyncify, '-O2'];
}

/** Where a converted program goes. The digest changes along with anything that it is made from. */
function converted_path(name: string, source: string): string {
	const options = [true, false].flatMap(is_linked => wasm_opt_arguments(is_linked, suspending_calls));
	return join(cache, `${name}-${digest(source, binaryen.version, ...options)}.wasm`);
}

interface Conversion {
	name: string;
	original: string;
	converted: string;
}

/** What the C library has that can end up in one of the {@link suspending_calls}, on its own or in something that is given to it */
async function suspending_functions(): Promise<string[]> {
	const options = ['asyncify-verbose', 'asyncify-ignore-indirect', 'asyncify-imports@' + suspending_calls.join(',')].map(option => '--pass-arg=' + option);
	const { stdout } = await promisify(execFile)('node_modules/.bin/wasm-opt', [...wasm_features, '--asyncify', ...options, '--print', libc_path, '-o', '/dev/null'], {
		maxBuffer: Infinity,
	});

	// A function can have several names
	const suspending = new Set(Array.from(stdout.matchAll(/^\[asyncify\] (\S+) can change the state/gm), ([, name]) => '$' + name));
	const exported = Array.from(stdout.matchAll(/^ \(export "([^"]+)" \(func (\S+)\)\)/gm), ([, name, func]) => ({ name, func }));
	return [...musl.with_callbacks, ...exported.filter(({ func }) => suspending.has(func)).map(({ name }) => name)];
}

const exports_of = (module: WebAssembly.Module): Set<string> => new Set(WebAssembly.Module.exports(module).map(({ name }) => name));

/**
 * What else a module imports that can end up in one of the {@link suspending_calls}, which is any function of another library.
 * Weak functions are imported by the module that defines them as well.
 */
async function suspending_imports(module: WebAssembly.Module): Promise<string[]> {
	const libc = exports_of(new WebAssembly.Module(fs.readFileSync(libc_path)));
	const harmless = libc.difference(new Set(await suspending_functions())).union(exports_of(module));

	return WebAssembly.Module.imports(module)
		.filter(({ module, kind, name }) => module == 'env' && kind == 'function' && !harmless.has(name))
		.map(({ name }) => 'env.' + name);
}

/** Convert a program with Binaryen, which can take more than a minute */
async function convertProgram({ original, converted }: Conversion): Promise<io.jobs.JobResult> {
	const unfinished = converted + '.unfinished';
	try {
		const module = new WebAssembly.Module(fs.readFileSync(original));
		const is_linked = WebAssembly.Module.imports(module).some(({ kind }) => kind == 'memory');
		const suspending = [...suspending_calls, ...(is_linked ? await suspending_imports(module) : [])];
		await promisify(execFile)('node_modules/.bin/wasm-opt', [...wasm_opt_arguments(is_linked, suspending), original, '-o', unfinished]);
	} catch (error) {
		return { status: 'failed', text: io.errorText(error) };
	}
	fs.chmodSync(unfinished, fs.statSync(original).mode);
	fs.renameSync(unfinished, converted);
	return { status: 'succeeded', text: `${(fs.statSync(converted).size / 1048576).toFixed(1)} MB` };
}

async function convertPrograms(conversions: Conversion[]): Promise<void> {
	if (!conversions.length) return;
	const { failed } = await io.jobs.runWithData(
		{ concurrency: availableParallelism(), jobStartText: 'converting', name: ({ name }: Conversion) => name, run: convertProgram },
		conversions
	);
	if (failed) throw new Error('Some programs could not be converted');
}

/**
 * Get programs and libraries that are ready to run. What isn't in the cache yet is built one after the other, since they share a C library.
 * @returns where they are, by name
 */
async function getPrograms(names: string[]): Promise<Map<string, string>> {
	const unknown = names.find(name => !all_programs.includes(name));
	if (unknown) throw new Error('Unknown program: ' + unknown);

	fs.mkdirSync(cache, { recursive: true });
	fs.mkdirSync(build_root, { recursive: true });
	fs.rmSync(build_log, { force: true });

	const programs = new Map<string, string>();
	const conversions: Conversion[] = [];
	const libc = converted_path(libc_name, JSON.stringify(common));
	if (names.includes(libc_name)) programs.set(libc_name, libc);
	if (names.includes(libc_name) && !fs.existsSync(libc)) {
		await buildToolchain();
		await buildMusl();
		conversions.push({ name: libc_name, original: libc_path, converted: libc });
	}

	for (const name of names) {
		if (!(name in built_programs)) continue;
		const program = built_programs[name];
		const converted = converted_path(name, JSON.stringify([common, program]));
		programs.set(name, converted);
		if (fs.existsSync(converted)) continue;

		await buildToolchain();
		await buildMusl();
		conversions.push({ name, original: await buildProgram(program), converted });

		if (!program.links) continue;
		const quoted = fs.readFileSync(join(build_root, program.name, 'build', program.links), 'utf8').matchAll(/"([^"]+)"/g);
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

	await convertPrograms(conversions);
	return programs;
}

/** What everything that is built from source depends on */
const common = [musl, toolchain.sha256, compiler_options, linker_options, musl_options];

const all_programs = [libc_name, ...Object.keys(built_programs), ...Object.keys(precompiled.programs)];

/** Everything in the system, before it is packed */
const system_root = 'tmp/system';
const system_bin = join(system_root, 'usr/bin');

async function installPrograms(): Promise<void> {
	const lib = join(system_root, 'usr/lib');
	fs.mkdirSync(lib, { recursive: true });

	for (const [name, converted] of await getPrograms(all_programs)) {
		const path = join(name == libc_name ? lib : system_bin, name);
		fs.copyFileSync(converted, path);
		fs.chmodSync(path, 0o755);

		if (!fs.existsSync(converted + '.links')) continue;
		for (const link of fs.readFileSync(converted + '.links', 'utf8').split('\n')) fs.symlinkSync(name, join(system_bin, link));
	}

	fs.symlinkSync('bash', join(system_bin, 'sh'));
	fs.symlinkSync(libc_name, join(lib, 'ld-musl-wasm32.so.1'));
}

/** Install something that is built with meson into a directory, and for what is built after it */
async function installProject(project: Project, into: string): Promise<void> {
	const { name, url, options } = project;
	const source = 'commit' in project ? await clone(name, url, project.commit) : await unpack(project);

	const tool = (name: string): string => `${name} = '${build_root}/toolchain/llvm-${name}'`;
	const cross_file = join(build_root, 'cross.ini');
	const cross = [
		'[binaries]',
		`c = '${build_root}/cc'`,
		...['ar', 'ranlib', 'strip', 'objcopy'].map(tool),
		"pkg-config = 'pkg-config'",
		'[properties]',
		`sys_root = '${sysroot}'`,
		`pkg_config_libdir = '${sysroot}/usr/lib/pkgconfig'`,
		'needs_exe_wrapper = true',
		'[host_machine]',
		"system = 'linux'",
		"cpu_family = 'wasm32'",
		"cpu = 'wasm32'",
		"endian = 'little'",
	];
	fs.writeFileSync(cross_file, cross.join('\n') + '\n');

	await step('Configuring ' + name, () => run(source, 'meson', ['setup', 'build-wasm', '--cross-file', cross_file, ...systemd.options, ...options.map(option => '-D' + option)]));
	await step('Building ' + name, () => run(source, 'ninja', ['-C', 'build-wasm']));
	for (const destination of [sysroot, into]) await run(source, 'meson', ['install', '--quiet', '--no-rebuild', '-C', 'build-wasm', '--destdir', resolve(destination)]);
}

function is_module(path: string): boolean {
	const file = fs.openSync(path, 'r');
	const magic = Buffer.alloc(4);
	fs.readSync(file, magic);
	fs.closeSync(file);
	return magic.toString('latin1') == '\0asm';
}

const files_in = (directory: string): string[] =>
	fs
		.readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile())
		.map(({ parentPath, name }) => join(parentPath, name))
		.sort();

/** What is added to the system to start it with systemd @returns the archive */
async function getSystemd(): Promise<string> {
	const configuration = files_in('systemd').map(path => path + '\n' + fs.readFileSync(path, 'utf8'));
	const archive = converted_path('systemd', JSON.stringify([common, systemd, configuration])).replace(/\.wasm$/, '.tar.gz');
	if (fs.existsSync(archive)) return archive;

	fs.mkdirSync(cache, { recursive: true });
	fs.mkdirSync(build_root, { recursive: true });
	await buildToolchain();
	await buildMusl();

	const root = join(build_root, 'systemd-root');
	fs.rmSync(root, { recursive: true, force: true });
	for (const project of systemd.projects as Project[]) await installProject(project, root);

	for (const path of fs.globSync(systemd.exclude, { cwd: root })) fs.rmSync(join(root, path), { recursive: true });
	await convertPrograms(
		files_in(root)
			.filter(is_module)
			.map(path => ({ name: basename(path), original: path, converted: path }))
	);

	fs.cpSync('systemd', root, { recursive: true, verbatimSymlinks: true });
	await pack(root, archive);
	return archive;
}

/** What files in archives say about when they were changed, so that archives only change along with files */
const archive_time = Date.UTC(2026, 11, 1) / 1000;

/** Make an archive, in which everything is root's no matter who built it */
async function pack(directory: string, archive: string): Promise<void> {
	const options = ['--format=ustar', '--sort=name', '--owner=0', '--group=0', '--numeric-owner', '--mode=go-w', `--mtime=@${archive_time}`];
	const { stdout } = await promisify(execFile)('tar', [...options, '-C', directory, '-c', '.'], { encoding: 'buffer', maxBuffer: Infinity });
	fs.writeFileSync(archive + '.unfinished', gzipSync(stdout, { level: 9 }));
	fs.renameSync(archive + '.unfinished', archive);
}

/** Put archives where they are downloaded from. They can be cached forever, since the names change along with what is in them. */
function publish(archives: Record<string, string>): void {
	for (const old of fs.globSync(outdir + '/*.tar.gz')) fs.rmSync(old);

	const published: SystemArchives = {};
	for (const [name, archive] of Object.entries(archives)) {
		const data = fs.readFileSync(archive);
		const path = `${name}-${digest(data).slice(0, 16)}.tar.gz`;
		fs.writeFileSync(join(outdir, path), data);
		published[name] = { path, size: data.byteLength };
	}
	fs.writeFileSync(outdir + '/system.json', JSON.stringify(published));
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
	outdir: system_bin,
	packages: 'external',
	entryPoints: ['src/bin/*.ts'],
};

const interpreter_config: BuildOptions = {
	...shared_config,
	outdir: system_bin,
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
					fs.rmSync(system_root, { recursive: true, force: true });
					fs.cpSync('system', system_root, { recursive: true, verbatimSymlinks: true });
					fs.mkdirSync(system_bin, { recursive: true });
					for (const [link, target] of Object.entries({ bin: 'usr/bin', sbin: 'usr/bin', lib: 'usr/lib', 'usr/sbin': 'bin' }))
						fs.symlinkSync(target, join(system_root, link));

					await build(bin_config);
					await build(interpreter_config);
					for (const file of fs.globSync(system_bin + '/*.js')) {
						fs.chmodSync(file, 0o755);
						fs.renameSync(file, file.slice(0, -3));
					}

					await installPrograms();
					writeOsRelease(system_root + '/etc/os-release');

					const archive = 'tmp/system.tar.gz';
					await pack(system_root, archive);
					publish({ system: archive, ...(with_systemd && { systemd: await getSystemd() }) });
				});
			},
		},
	],
};

switch (command) {
	case 'programs':
		await getPrograms(names.length ? names : all_programs).catch(io.exit);
		break;
	case 'systemd':
		await getSystemd().catch(io.exit);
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
