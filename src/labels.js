import { MINUTE, HOUR, DAY } from './time.js';

export const STAGE_LABELS = {
  form: 'Waiting for parent form',
  app: 'Waiting for first login',
  questions: 'Answering questions',
  active: 'Onboarded',
};

export function humanDuration(ms) {
  if (ms < MINUTE) return 'under a minute';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h`;
  const hours = Math.floor((ms % DAY) / HOUR);
  return `${Math.floor(ms / DAY)} d${hours ? ` ${hours} h` : ''}`;
}
