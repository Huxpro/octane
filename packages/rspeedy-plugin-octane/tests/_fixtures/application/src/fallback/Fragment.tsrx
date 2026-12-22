/** @jsxImportSource @octanejs/lynx/intrinsics */
export function Fragment(props: { readonly label: string }) @{
	<view class="fragment">
		<>
			<text>{props.label as string}</text>
			<text>tail</text>
		</>
	</view>
}
