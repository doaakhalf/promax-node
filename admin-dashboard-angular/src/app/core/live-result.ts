/** Human text for how a live session ended, as it is shown next to the coach's earning. */
export const liveResult = (status?: string, settlement?: string): string => {
  switch (status) {
    case 'completed':
      return 'Completed';
    case 'no_show_athlete':
      return 'Athlete no-show (counted for coach)';
    case 'cancelled_by_athlete':
      return settlement === 'split'
        ? 'Late cancel by athlete (reduced share)'
        : 'Late cancel by athlete (full share)';
    default:
      return status || '—';
  }
};
