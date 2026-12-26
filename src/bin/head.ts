import * as fs from 'fs';
import { parseArgs } from 'util';

const message = (error: unknown) => (Error.isError(error) ? error.message : String(error));

const { values: options, positionals } = parseArgs({
	// `head -5` is the same as `head -n 5`
	args: process.argv.slice(1).map((arg, i) => (i ? arg : arg.replace(/^-(\d+)$/, '-n$1'))),
	options: {
		lines: { short: 'n', type: 'string', default: '10' },
		bytes: { short: 'c', type: 'string' },
		quiet: { short: 'q', type: 'boolean', default: false },
		verbose: { short: 'v', type: 'boolean', default: false },
	},
	allowPositionals: true,
});

const limit = options.bytes ?? options.lines;
if (!/^\d+$/.test(limit)) throw `head: invalid number: '${limit}'`;

const buffer = new Uint8Array(65536);

/** How much of `chunk` is wanted, and how many lines or bytes are left after it */
function take(chunk: Uint8Array, remaining: number): [length: number, remaining: number] {
	if (options.bytes !== undefined) {
		const length = Math.min(chunk.length, remaining);
		return [length, remaining - length];
	}

	let end = 0;
	while (remaining) {
		const newline = chunk.indexOf(10, end);
		if (newline < 0) return [chunk.length, remaining];
		end = newline + 1;
		remaining--;
	}
	return [end, 0];
}

function copy(fd: number): void {
	let remaining = Number(limit);

	while (remaining) {
		const read = fs.readSync(fd, buffer);
		if (!read) return;

		const [length, left] = take(buffer.subarray(0, read), remaining);
		fs.writeSync(1, buffer.subarray(0, length));
		remaining = left;
	}
}

const files = positionals.length ? positionals : ['-'];
const headers = options.verbose || (files.length > 1 && !options.quiet);

let failed = false;
let first = true;

for (const file of files) {
	try {
		const fd = file == '-' ? 0 : fs.openSync(file, 'r');
		try {
			if (headers) process.stdout.write(`${first ? '' : '\n'}==> ${file == '-' ? 'standard input' : file} <==\n`);
			first = false;
			copy(fd);
		} finally {
			if (fd) fs.closeSync(fd);
		}
	} catch (error) {
		failed = true;
		console.error(`head: ${file}: ${message(error)}`);
	}
}

if (failed) process.exit(1);
