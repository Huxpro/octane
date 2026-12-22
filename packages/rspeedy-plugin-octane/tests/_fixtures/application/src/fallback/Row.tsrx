/** @jsxImportSource @octanejs/lynx/intrinsics */
export function Row(props: { readonly label: string }) @{
	<view class="row">
		<text>{props.label as string}</text>
	</view>
}
