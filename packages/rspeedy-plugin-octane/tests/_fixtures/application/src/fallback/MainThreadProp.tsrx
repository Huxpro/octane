/** @jsxImportSource @octanejs/lynx/intrinsics */
export function MainThreadProp(props: { readonly label: string }) @{
	const onLongPress = () => {
		'main thread';
	};
	<view class="main-thread-prop" main-thread:bindlongpress={onLongPress}>
		<text>{props.label as string}</text>
	</view>
}
