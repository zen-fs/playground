import type { FileSystem } from '@zenfs/core';
import { CopyOnWrite, InMemory, resolveMountConfig } from '@zenfs/core';
import { Tar } from '@zenfs/archives';
import $ from 'jquery';
import { warn } from 'kerium/log';

/** Where the parts of the system are, by name. Their sizes are in bytes, compressed. */
export type SystemArchives = Record<string, { path: string; size: number }>;

/** Keeps archives after they were downloaded. Browsers don't have it for pages that aren't secure, and can refuse to open it. */
const cache = 'caches' in globalThis ? await caches.open('system').catch(() => undefined) : undefined;

/** What there is to download, which can't be cached since it says which archives are the current ones */
const available: Promise<SystemArchives> = fetch('system.json', { cache: 'no-cache' }).then(response => {
	if (!response.ok) throw new Error('Failed to find out what to download: ' + response.status);
	return response.json() as Promise<SystemArchives>;
});

/** Whether the page has some part of the system */
export function hasArchive(name: string): Promise<boolean> {
	return available.then(
		archives => name in archives,
		() => false
	);
}

const loading = $('#loading');

function showProgress(received: number, total: number): void {
	const megabytes = [received, total].map(size => (size / 1e6).toFixed(1));
	loading.show();
	loading.find('progress').attr({ value: received, max: total });
	loading.find('.message').text(`Downloading the system: ${megabytes.join('/')} MB`);
}

/** @param progress gets how many bytes were received each time there are more */
async function download(path: string, size: number, progress: (received: number) => void): Promise<Blob> {
	const response = await fetch(path);
	if (!response.ok) throw new Error(`Failed to download ${path}: ${response.status}`);

	const chunks: Uint8Array<ArrayBuffer>[] = [];
	for await (const chunk of response.body!) {
		chunks.push(chunk);
		progress(chunk.byteLength);
	}

	const archive = new Blob(chunks);
	if (archive.size != size) throw new Error(`Only got ${archive.size} of ${size} bytes of ${path}`);

	// There might not be enough storage
	await cache?.put(path, new Response(archive)).catch((error: unknown) => warn(`Could not keep ${path}: ${String(error)}`));
	return archive;
}

function decompress(archive: Blob): Promise<Uint8Array<ArrayBuffer>> {
	return new Response(archive.stream().pipeThrough(new DecompressionStream('gzip'))).bytes();
}

/** Remove archives that were replaced since the last time */
async function cleanCache(archives: SystemArchives): Promise<void> {
	const current = new Set(Object.values(archives).map(({ path }) => new URL(path, location.href).href));
	for (const request of (await cache?.keys()) ?? []) if (!current.has(request.url)) await cache!.delete(request);
}

/**
 * Download the parts of the system that the page has, unless they are cached. Files in later ones replace the ones in earlier ones.
 * @returns a file system for `/`, which keeps changes in memory
 */
export async function loadSystem(names: string[]): Promise<FileSystem> {
	try {
		const archives = await available;
		const parts = await Promise.all(names.filter(name => name in archives).map(async name => ({ ...archives[name], cached: await cache?.match(archives[name].path) })));
		const total = parts.reduce((sum, { size, cached }) => (cached ? sum : sum + size), 0);
		let received = 0;

		// Tar files can be put after each other
		const contents = await Promise.all(
			parts.map(async ({ path, size, cached }) => {
				const archive = cached ? await cached.blob() : await download(path, size, length => showProgress((received += length), total));
				return await decompress(archive);
			})
		);
		const data = await new Blob(contents).bytes();
		void cleanCache(archives);
		loading.hide();

		return await resolveMountConfig({
			backend: CopyOnWrite,
			readable: Tar.create({ data, name: 'system' }),
			writable: { backend: InMemory, label: 'root-cow' },
		});
	} catch (error) {
		loading.show().addClass('failed').find('.message').text(String(error));
		throw error;
	}
}
