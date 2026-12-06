// The release build sets this constant with Bun's --define option.
declare const PINGCREW_STANDALONE: boolean;
export const standalone = typeof PINGCREW_STANDALONE !== 'undefined' && PINGCREW_STANDALONE;
