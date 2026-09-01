import { HistoryEntry } from '../types/anime';
import { Clock } from 'lucide-react';

const DAY_MS = 86_400_000;

const startOfDay = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

const dayLabel = (iso: string) => {
  const date = new Date(iso);
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / DAY_MS);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

const timeLabel = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });

export const WatchHistory = ({ history }: { history: HistoryEntry[] }) => {
  let previousDay = '';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-bold text-[#F4F1F5] uppercase tracking-wider flex items-center gap-2">
          <Clock className="w-4 h-4 text-[#8A8494]" />
          Recent Activity
        </h3>
        <button type="button" className="text-xs text-[#8A8494] hover:text-[#F84982] transition-colors">
          View All
        </button>
      </div>

      <div className="space-y-1">
        {history.map((entry) => {
          const currentDay = dayLabel(entry.watchedAt);
          const showHeader = currentDay !== previousDay;
          previousDay = currentDay;

          return (
            <div key={entry.id}>
              {showHeader && (
                <div className="text-[10px] font-bold text-[#8A8494] uppercase tracking-widest mt-4 mb-2 first:mt-0">
                  {currentDay}
                </div>
              )}
              <div className="flex items-center py-2 px-3 rounded hover:bg-[#1D1A23] transition-colors group border-b border-[#302B38]/30 last:border-0">
                <span className="text-[11px] font-mono text-[#8A8494] w-12 group-hover:text-[#F84982] transition-colors">
                  {timeLabel(entry.watchedAt)}
                </span>
                <span className="text-sm font-medium text-[#B8B2BE] flex-1 group-hover:text-[#F4F1F5] transition-colors">
                  {entry.animeTitle}
                </span>
                <span className="text-xs text-[#8A8494]">
                  Episode {entry.episode}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
