export interface RunMessage { id: number; thread?: string; [key: string]: unknown }
export interface Run { msgs: RunMessage[]; exhausted: boolean; stamps: Map<number, number> }
export function absorbChunk(run: Run | undefined, chunk: RunMessage[], reachedStart?: boolean, stamp?: number): Run;
export function prependPage(run: Run | undefined, page: RunMessage[], anchor: number, hasMore: boolean, stamp?: number): Run;
