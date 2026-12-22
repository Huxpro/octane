/** @jsxImportSource @octanejs/lynx/intrinsics */
export function HostAttribute(props: { readonly label: string }) @{
	<view class="host-attribute" lynx-test-tag="host-attribute">
		<text>{props.label as string}</text>
	</view>
}
