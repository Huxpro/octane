import assert from 'node:assert/strict';
import test from 'node:test';

import { pairedRatio, parseLine, segment, startupSample, verdict } from './lib.mjs';

const android = (t, message) => parseLine(`  ${t}  10 10 I lynx : ${message}`, 'android');
const TAP =
	'[INFO:touch_event_handler.cc(1334)] SendPageEvent TouchEvent: tap with function: vue:1';
const PATCH = '[INFO:element_manager.cc(1704)] ElementManager::OnPatchFinishForFiber WithPatch!';
const LAYOUT = '[INFO:layout_context.cc(882)] [Layout] layout finish with result size';

test('engine lines parse to microseconds on both platforms', () => {
	assert.deepEqual(android('100.000250', TAP), { t: 100000.25, kind: 'tap' });
	const ios = parseLine(
		JSON.stringify({
			timestamp: '2026-12-20 00:38:05.705240-0800',
			eventMessage: `[lynx] ${LAYOUT}`,
		}),
		'ios',
	);
	assert.equal(ios.kind, 'layout');
	assert.ok(Math.abs(ios.t - (Date.parse('2026-12-20T08:38:05Z') + 705.24)) < 1e-3);
	assert.equal(android('1.0', 'ElementManager::OnPatchFinishForFiber NoPatch!'), null);
	assert.equal(parseLine('Filtering the log data', 'ios'), null);
});

const plan = [
	['create@1k', 'create1k', 0],
	['select@1k', 'label', 0, 1],
];
const good = () => [
	android('1.000000', 'LynxView dispatchTouchEvent, this: 1, touch: 0 x: 1'),
	android('1.005000', TAP),
	android('1.100000', PATCH),
	android('1.150000', LAYOUT),
	android('2.000000', TAP),
	android('2.002000', PATCH),
	android('2.003000', PATCH),
];

test('select ends at a patch, everything else at the last layout', () => {
	const { ok, samples } = segment(good(), plan);
	assert.equal(ok, true);
	assert.ok(Math.abs(samples[0].tapToEnd - 145) < 1e-6);
	assert.ok(Math.abs(samples[0].touchToTap - 5) < 1e-6);
	assert.ok(Math.abs(samples[1].tapToFirstPatch - 2) < 1e-6);
	assert.ok(Math.abs(samples[1].tapToEnd - 3) < 1e-6);
});

test('a lost tap, a missing end and a crash are failures, not samples', () => {
	assert.match(segment(good().slice(0, 4), plan).reason, /tap count 1 != 2/);
	assert.match(
		segment(
			good().filter((event) => event.kind !== 'layout'),
			plan,
		).reason,
		/0:create@1k/,
	);
	const crashed = [
		...good().slice(0, 3),
		android('1.2', 'global reference table overflow (max=51200)'),
	];
	assert.equal(segment(crashed, plan).reason, 'native crash');
});

test('startup needs a layout after the last template load', () => {
	const load = android(
		'5.0',
		'start TemplateAssembler::LoadTemplate, url:http://x/main.lynx.bundle',
	);
	assert.equal(startupSample([android('4.0', LAYOUT), load]), null);
	assert.equal(startupSample([load, android('5.2', LAYOUT)]), 200);
});

test('ratios are paired by round and judged by the #291 rules', () => {
	const ratio = pairedRatio([
		[50, 100],
		[60, 120],
		[5, 10],
	]);
	assert.ok(Math.abs(ratio.ratio - 0.5) < 1e-9 && Math.abs(ratio.high - 0.5) < 1e-9);
	assert.equal(verdict({ low: 0.9, high: 0.99 }), 'win');
	assert.equal(verdict({ low: 0.9, high: 1.04 }), 'non-inferior');
	assert.equal(verdict({ low: 0.9, high: 1.2 }), 'inconclusive');
	assert.equal(verdict({ low: 1.01, high: 1.2 }), 'loss');
});
