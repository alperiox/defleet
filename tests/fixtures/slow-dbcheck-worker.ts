// A stand-in integrity-scan worker that is slow on purpose: it burns the CPU for 400 ms, whatever the hardware, then answers.
export {};
declare const self: Worker;
self.onmessage = () => { const end = performance.now() + 400; while (performance.now() < end) { /* a scan */ } self.postMessage("ok"); };
