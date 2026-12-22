/** @jsxImportSource @octanejs/lynx/intrinsics */
export function HostKey(props: { readonly id: string }) @{
	<view class="host-key" key={props.id}>
		<text>keyed</text>
	</view>
}
