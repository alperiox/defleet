export function voicePreferences(saved:any): {transport:'live'|'classic';interruption:'speakers'|'headphones'};
export function liveRetryDelay(count:number): number|null;
export function liveStatus(event:any): string|null;
export function mergeLiveSnapshot(previous:any[],snapshot:any): any[];
