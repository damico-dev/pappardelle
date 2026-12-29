// Packs a slot into a recording, or unpacks one, in a box without a login: a
// recording is an agent's work, so nothing of it is opened outside.
//
//   bun pack.ts pack <slot>
//   bun pack.ts unpack <slot> <recording>

import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import type {Recorded} from './run-one.ts';
import {inSlot, moveTo} from './world.ts';

const [verb = '', slot = '', recording = ''] = process.argv.slice(2);
switch (verb) {
	case 'pack': {
		const {packed} = inSlot(slot);
		execFileSync('tar', [
			'-C',
			slot,
			...['bin', 'tmp', 'packed.tar', 'job.json'].map(
				name => `--exclude=./${name}`,
			),
			'-cf',
			packed,
			'.',
		]);
		break;
	}

	case 'unpack': {
		execFileSync('tar', ['-C', slot, '-xf', `${recording}.tar`]);
		const recorded = JSON.parse(
			readFileSync(`${recording}.json`, 'utf8'),
		) as Recorded;
		moveTo(slot, recorded.slot);
		break;
	}

	default: {
		throw new Error('Usage: pack.ts pack|unpack <slot> [recording]');
	}
}
