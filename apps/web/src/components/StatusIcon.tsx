import type { Tone } from '../lib/jobView';
import { AlertIcon, BarsIcon, CheckIcon, ClockIcon, QuestionIcon } from './icons';

export function StatusIcon({ tone }: { tone: Tone }) {
  const icon = {
    waiting: <ClockIcon size={22} />,
    working: <BarsIcon size={22} />,
    ready: <CheckIcon size={22} />,
    failed: <AlertIcon size={22} />,
    unknown: <QuestionIcon size={22} />,
  }[tone];
  return <div className={`status-icon tone-${tone}`}>{icon}</div>;
}
