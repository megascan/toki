import { Search, Bell, Filter } from 'lucide-react';

export const TopBar = () => {
  return (
    <div className="h-16 border-b border-[#302B38] bg-[#111016] sticky top-0 z-30 flex items-center justify-between px-8">
      <div className="flex-1 max-w-xl">
        <div className="relative group">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#8A8494] group-focus-within:text-[#F84982] transition-colors" />
          <input
            type="text"
            aria-label="Search anime"
            placeholder="Search anime, characters, studios..."
            className="w-full bg-[#17151D] border border-[#302B38] rounded-md py-2 pl-10 pr-4 text-sm text-[#F4F1F5] placeholder-[#8A8494] focus:outline-none focus:border-[#F84982]/50 transition-colors"
          />
        </div>
      </div>

      <div className="flex items-center gap-4">
        <button
          type="button"
          aria-label="Notifications, new activity"
          className="p-2 text-[#8A8494] hover:text-[#F4F1F5] transition-colors relative rounded-md"
        >
          <Bell className="w-5 h-5" />
          <span aria-hidden="true" className="absolute top-2 right-2 w-2 h-2 bg-[#F84982] rounded-full border-2 border-[#111016]"></span>
        </button>
        <button
          type="button"
          className="flex items-center gap-2 px-3 py-1.5 rounded bg-[#1D1A23] border border-[#302B38] text-xs font-bold text-[#B8B2BE] hover:bg-[#25212C] transition-colors"
        >
          <Filter className="w-3 h-3" />
          Filters
        </button>
      </div>
    </div>
  );
};
