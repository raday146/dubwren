/** The bytes of `target/.../dsp_kernels.wasm` (vite.config.ts); `null` until `just build-wasm`. */
declare module "virtual:dsp-kernels" {
  const bytes: Uint8Array | null;
  export default bytes;
}
