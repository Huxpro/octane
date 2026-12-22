/** @jsxImportSource @octanejs/lynx/intrinsics */
import { Row } from './Row.tsrx';

function Keyed(props: { readonly id: string }) @{
	<view class="keyed" key={props.id}>
		<text>keyed</text>
	</view>
}

export function Mixed(props: { readonly id: string }) @{
	<view class="mixed">
		<Row label="header" />
		<Keyed id={props.id} />
	</view>
}
