export function decimateTo16k(input: Float32Array, fromRate: number): Float32Array;
export function resampleTo16k(samples: Float32Array | Float32Array[], fromRate: number): Promise<Float32Array>;
export function encodeWavBlob(samples: Float32Array | Float32Array[], sampleRate?: number): Blob;

export function wavRecorder(stream:MediaStream, context?:AudioContext):any;
