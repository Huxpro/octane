/** @jsxImportSource @octanejs/lynx/intrinsics */
import type { OctaneNode } from 'octane';

export function Hole(props: { readonly content: OctaneNode }) @{
	<view class="hole">{props.content}</view>
}
