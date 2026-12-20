/** @jsxImportSource @octanejs/lynx/intrinsics */
import { Row } from './Row.tsrx';

export function CrossModule(props: { readonly items: readonly string[] }) @{
	<view class="cross-module">
		<Row label="header" />
		@for (const item of props.items; key item) {
			<Row label={item} />
		}
	</view>
}
