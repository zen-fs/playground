import '@xterm/xterm/css/xterm.css';
import './styles.css';

import { fs, mount, umount } from '@zenfs/core';
import { defaultContext } from '@zenfs/core/internal/contexts.js';
import { isAbsolute } from '@zenfs/core/path';
import { init, machine_ops } from '@zenfs/linux';
import $ from 'jquery';
import { openPath, switchTab } from './common.js';
import { cmdline, with_systemd } from './config.js';
import './editor.js';
import { location } from './explorer.js';
import './device_tree.js';
import { loadSystem } from './system.js';
import { log } from 'kerium';

// Switching tabs
$<HTMLButtonElement>('#nav button').on('click', e => switchTab(e.target.name));

location.on('change', () => {
	const value = location.val() ?? '';
	if (!isAbsolute(value)) {
		location.val(defaultContext.pwd);
		return;
	}

	if (!fs.existsSync(value)) {
		location.val(defaultContext.pwd);
		return;
	}

	openPath(value);
});

const search = new URLSearchParams(window.location.search);

if (search.has('tab')) switchTab(search.get('tab')!);

Object.assign(globalThis, { fs });

log.configure({
	level: 'debug',
	format: log.fancy({ colorize: 'message', style: 'css' }),
});

// we don't have to deal with initramfs, so we can just swap the root mount before running init
const system = await loadSystem(with_systemd ? ['system', 'systemd'] : ['system']);
await umount('/');
mount('/', system);

machine_ops.restart = () => window.location.reload();

await init({
	env: {
		TERM: 'xterm-256color',
		PATH: '/bin',
	},
	cmdline,
	quiet: true,
});
