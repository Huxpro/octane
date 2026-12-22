/** @jsxImportSource @octanejs/lynx/intrinsics */
import { runOnMainThread, useMainThreadRef } from '@octanejs/lynx';
import { useLayoutEffect, useState } from 'octane';

export function ThreadFunctionEligible(props: { readonly prefix: string }) @{
	const [reply, setReply] = useState('pending');
	const visits = useMainThreadRef(0);
	const measure = () => {
		'main thread';
		visits.current += 1;
		return props.prefix + ':' + visits.current;
	};
	const invoke = runOnMainThread(measure);

	useLayoutEffect(() => {
		void invoke().then(setReply);
	}, [invoke]);

	<view>
		<text>{reply as string}</text>
	</view>
}
