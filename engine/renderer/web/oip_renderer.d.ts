/* tslint:disable */
/* eslint-disable */

export class Viewer {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    bind_motion(links: boolean, ends: Uint32Array, slots: Uint32Array, local: Float64Array): void;
    body_poses(rows: Uint32Array, positions: Float32Array, rotations: Float32Array): void;
    buffer_bytes(): number;
    capture(camera: Float32Array, width: number, height: number): Promise<any>;
    capture_depth(camera: Float32Array, width: number, height: number, far: number, noise: number, seed: number): Promise<any>;
    static create(canvas: HTMLCanvasElement, bytes: Uint8Array, copies?: number | null, resolution?: number | null, shadow_size?: number | null, reflections?: boolean | null, ambient_occlusion?: boolean | null): Promise<Viewer>;
    deform(draw: number, vertices: Float32Array, sphere: Float32Array): void;
    device_lost(): boolean;
    /**
     * Rigid editor placements shared with the native viewport: bind once, then send
     * updated root matrices (39) or an exact translation delta (40).
     */
    drag_poses(op: number, a: any, b?: any | null, c?: any | null, d?: any | null, e?: any | null): void;
    /**
     * A canvas can retain its image between editor ticks. Other callers can request a fresh draw.
     */
    draw(camera: Float32Array, cull: boolean, retain?: boolean | null): boolean;
    draw_calls(): number;
    draw_eyes(eyes: Float32Array): void;
    fabric(rows: Uint32Array, offsets: Uint32Array): void;
    /**
     * Sample the indexed colour commands and timestamps without blocking the next frame.
     */
    frame_stats(): Promise<any>;
    geometry(bytes: Uint8Array, clear: boolean, pages?: Uint32Array | null): void;
    grow(inserts: Uint32Array): void;
    highlight(rows: Uint32Array): void;
    link_poses(rows: Uint32Array, poses: Float64Array, adjustments: Float64Array): void;
    load_motion(bytes: Uint8Array): Float32Array;
    materials(rows: Uint32Array, words: Uint32Array): void;
    overlay(vertices: Uint32Array): void;
    preview(camera: Float32Array, width: number, height: number, rows: Uint32Array): Promise<any>;
    ray(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far?: number | null): Float32Array;
    /**
     * Group independent world-space casts in one Wasm call, preserving hit order per ray.
     */
    rays(rays: Float32Array): Array<any>;
    refine(size: number, layer: number, data: Uint8Array): boolean;
    release_texture_pages(): number;
    /**
     * A structural edit needs new mesh buffers, but can keep the device and canvas.
     */
    replace(bytes: Uint8Array): Promise<void>;
    resize(width: number, height: number): void;
    rollers(words: Uint32Array): void;
    seek(time: number): void;
    set_environment(brightness: number, background: number): void;
    set_grid(interval: number, size: number): void;
    set_motion_time(seconds: number): void;
    shells(draws: Uint32Array, positions: Float32Array): void;
    state_key(): number;
    /**
     * Verify the GPU counters outside the timed loop. The first two values are
     * the submitted and visible instance counts. GPU milliseconds follow.
     */
    stats(): Promise<Float64Array>;
    sunlight(vp: Float32Array): void;
    texture_bytes(): number;
    texture_layer(dimension: number, layer: number, pixels: Uint8Array): void;
    /**
     * Drain the frame timestamps without holding a borrow across the GPU wait.
     */
    timings(): Promise<any> | undefined;
    update(rows: Uint32Array, values: Float32Array): void;
}

export function gpu_errors(handler: Function): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_viewer_free: (a: number, b: number) => void;
    readonly gpu_errors: (a: number) => void;
    readonly viewer_bind_motion: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly viewer_body_poses: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly viewer_buffer_bytes: (a: number) => number;
    readonly viewer_capture: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_capture_depth: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly viewer_create: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly viewer_deform: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly viewer_device_lost: (a: number) => number;
    readonly viewer_drag_poses: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly viewer_draw: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_draw_calls: (a: number) => number;
    readonly viewer_draw_eyes: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_fabric: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_frame_stats: (a: number) => number;
    readonly viewer_geometry: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly viewer_grow: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_highlight: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_link_poses: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly viewer_load_motion: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_materials: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_overlay: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_preview: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly viewer_ray: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly viewer_rays: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_refine: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_release_texture_pages: (a: number) => number;
    readonly viewer_replace: (a: number, b: number, c: number) => number;
    readonly viewer_resize: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_rollers: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_seek: (a: number, b: number, c: number) => void;
    readonly viewer_set_environment: (a: number, b: number, c: number) => void;
    readonly viewer_set_grid: (a: number, b: number, c: number) => void;
    readonly viewer_set_motion_time: (a: number, b: number) => void;
    readonly viewer_shells: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_state_key: (a: number) => number;
    readonly viewer_stats: (a: number) => number;
    readonly viewer_sunlight: (a: number, b: number, c: number, d: number) => void;
    readonly viewer_texture_bytes: (a: number) => number;
    readonly viewer_texture_layer: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly viewer_timings: (a: number) => number;
    readonly viewer_update: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wasm_bindgen_func_elem_2550: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_1232: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_1232_4: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_1232_5: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_2552: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_1233: (a: number, b: number, c: number) => void;
    readonly __wasm_bindgen_func_elem_1233_3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number) => void;
    readonly __wbindgen_export5: (a: number, b: number, c: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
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
