/** @jsxImportSource @octanejs/lynx/intrinsics */
function Tappable(props: { readonly onTap: () => void }) @{
	<view class="tappable" bindtap={props.onTap}>
		<text>tap</text>
	</view>
}

export function RootEvent(props: { readonly label: string }) @{
	<view class="root-event">
		<Tappable onTap={() => console.log(props.label)} />
	</view>
}
