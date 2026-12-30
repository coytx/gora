/* tslint:disable */
/* eslint-disable */

export class CanvasDoc {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `how`: left, hcenter, right, top, vcenter or bottom.
     */
    alignNodes(board: string, ids: string[], how: string): string;
    /**
     * The file text of a board, as it is saved.
     */
    boardText(id: string): string;
    /**
     * Keeps the copy here: it may be pasted into another board.
     */
    copyNodes(board: string, ids: string[]): boolean;
    deleteNodes(board: string, ids: string[]): string;
    dragDuplicate(): string[];
    dragEnd(commit: boolean): string;
    dragMove(dx: number, dy: number, zoom: number, meta: boolean, shift: boolean, alt: boolean): Float64Array;
    /**
     * `kind`: "move" or a handle. `items`: JSON of the gesture's items. `frame` and `others` are x, y, w, h.
     */
    dragStart(board: string, kind: string, items: string, frame: Float64Array | number[], others: Float64Array | number[], plain: boolean): void;
    duplicateNodes(board: string, ids: string[], dx: number, dy: number): string;
    groupNodes(board: string, ids: string[], name: string): string;
    /**
     * A shape drawn on the board (`newId`, `makeNode`, `insertNode`). `kind`: FRAME, RECTANGLE, ELLIPSE or TEXT.
     */
    insertShape(board: string, kind: string, x: number, y: number, w: number, h: number, name: string, parent: string): string;
    /**
     * `boxes` are x, y, w, h of the nodes `box_ids`, as the browser laid them out.
     */
    moveNodes(board: string, ids: string[], parent: string, index: number | null | undefined, box_ids: string[], boxes: Float64Array | number[]): string;
    constructor();
    /**
     * The board was drawn before and something it draws from changed since, not itself.
     */
    outdated(id: string, theme: string): boolean;
    pasteNodes(board: string, parent: string | null | undefined, dx: number, dy: number): string;
    removeBoard(id: string): void;
    renameNode(board: string, id: string, name: string): string;
    /**
     * `renderBoard` over the whole document (thumbnails), not kept.
     */
    renderWhole(id: string, theme: string): string;
    /**
     * `renderBoard` for the editor: `0` when the window's tree still holds, else a patch of it (or the whole tree).
     */
    render(id: string, theme: string, have: boolean): string;
    /**
     * Adds or replaces a board from its file text; its id.
     */
    setBoard(text: string): string;
    /**
     * `setFields` of one or several nodes (also the children an instance draws, through its overrides).
     */
    setFields(board: string, patches: string): string;
    /**
     * The downloaded font families.
     */
    setFonts(fonts: string[]): void;
    /**
     * The address an image ref stands for; `undefined` forgets it.
     */
    setMedia(src: string, url?: string | null): void;
    /**
     * The order of the boards in the document (who owns a component id that stands twice).
     */
    setOrder(ids: string[]): void;
    /**
     * The board's place on its page.
     */
    setPosition(board: string, x: number, y: number): string;
    /**
     * `current`: the fills as they are drawn (JSON), for a node that is not in the file.
     */
    setSolidFill(board: string, node: string, color: string, current?: string | null): string;
    setText(board: string, node: string, characters: string): string;
    setVariables(text: string): void;
    shiftOrder(board: string, ids: string[], direction: number): string;
    ungroupNode(board: string, id: string): string;
}

export class Graph {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The `FlowLayout` as JSON.
     */
    layoutFlow(expanded: string[], collapsed: string[]): string;
    layoutGrid(width: number, height: number): Float64Array;
    /**
     * The `SeqLayout` as JSON.
     */
    layoutSequence(width: number): string;
    layoutStructure(aspect?: number | null): Float64Array;
    constructor();
    /**
     * Lines over the last layout or the boxes set since. A street width left out is the router's own.
     */
    route(requests: Uint32Array | number[], street_x: number | null | undefined, street_y: number | null | undefined, apart: boolean): Float64Array;
    /**
     * Absolute x, y, w, h per node, for `route` over boxes that are not the last layout's.
     */
    setBoxes(ids: string[], boxes: Float64Array | number[], containers: Uint32Array | number[]): void;
    /**
     * The steps of a request flow and the translated templates its labels are made of.
     */
    setFlow(steps: string, strings: string): void;
    /**
     * `{nodes}` of a grid: boxes with their bands.
     */
    setGrid(json: string): void;
    /**
     * `{nodes, edges}` of a drawing with lines; the labels carry the sizes JavaScript measured.
     */
    setLines(json: string): void;
    setSequence(actors: string, items: string): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_canvasdoc_free: (a: number, b: number) => void;
    readonly __wbg_graph_free: (a: number, b: number) => void;
    readonly canvasdoc_alignNodes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_boardText: (a: number, b: number, c: number) => [number, number, number, number];
    readonly canvasdoc_copyNodes: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly canvasdoc_deleteNodes: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly canvasdoc_dragDuplicate: (a: number) => [number, number, number, number];
    readonly canvasdoc_dragEnd: (a: number, b: number) => [number, number, number, number];
    readonly canvasdoc_dragMove: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_dragStart: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number];
    readonly canvasdoc_duplicateNodes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_groupNodes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_insertShape: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number, number];
    readonly canvasdoc_moveNodes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number, number];
    readonly canvasdoc_new: () => number;
    readonly canvasdoc_outdated: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly canvasdoc_pasteNodes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_removeBoard: (a: number, b: number, c: number) => void;
    readonly canvasdoc_renameNode: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_render: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly canvasdoc_renderWhole: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly canvasdoc_setBoard: (a: number, b: number, c: number) => [number, number, number, number];
    readonly canvasdoc_setFields: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly canvasdoc_setFonts: (a: number, b: number, c: number) => void;
    readonly canvasdoc_setMedia: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly canvasdoc_setOrder: (a: number, b: number, c: number) => void;
    readonly canvasdoc_setPosition: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly canvasdoc_setSolidFill: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly canvasdoc_setText: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly canvasdoc_setVariables: (a: number, b: number, c: number) => void;
    readonly canvasdoc_shiftOrder: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly canvasdoc_ungroupNode: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly graph_layoutFlow: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly graph_layoutGrid: (a: number, b: number, c: number) => [number, number];
    readonly graph_layoutSequence: (a: number, b: number) => [number, number, number, number];
    readonly graph_layoutStructure: (a: number, b: number, c: number) => [number, number, number, number];
    readonly graph_new: () => number;
    readonly graph_route: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly graph_setBoxes: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly graph_setFlow: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly graph_setGrid: (a: number, b: number, c: number) => [number, number];
    readonly graph_setLines: (a: number, b: number, c: number) => [number, number];
    readonly graph_setSequence: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_alloc: () => number;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
