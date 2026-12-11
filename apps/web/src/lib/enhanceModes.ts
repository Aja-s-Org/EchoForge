import type { EnhanceMode } from '../api/types';

const ENHANCE_MODE_SUMMARIES: Record<EnhanceMode, string> = {
  denoise: 'noise removed',
  strong_denoise: 'heavy noise removed',
  remove_music: 'music removed',
  restore: 'speech restored',
};

/**
 * What an enhancement mode did to a recording, for job lists and job pages:
 * "Enhance · music removed". A mode that is missing (a job this tab stored
 * before it kept the mode) or unknown (a newer API) is just "enhanced".
 */
export function enhanceModeSummary(mode: string | undefined): string {
  return mode !== undefined && Object.prototype.hasOwnProperty.call(ENHANCE_MODE_SUMMARIES, mode)
    ? ENHANCE_MODE_SUMMARIES[mode as EnhanceMode]
    : 'enhanced';
}
