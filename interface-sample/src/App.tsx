import { Sidebar } from './components/Sidebar';
import { AnimeCard } from './components/AnimeCard';
import { StatCard, AchievementCard } from './components/Stats';
import { WatchHistory } from './components/WatchHistory';
import { MOCK_ANIME, MOCK_ACHIEVEMENTS, MOCK_HISTORY, MOCK_STATS } from './data/mockData';
import { Play, TrendingUp, Sparkles, Plus } from 'lucide-react';
import { TopBar } from './components/TopBar';

const Dashboard = () => {
  return (
    <div className="flex-1 overflow-y-auto bg-[#111016]">
      <TopBar />
      {/* Hero Section */}
      <div className="relative h-[300px] overflow-hidden">
        <div className="absolute inset-0 z-0">
          <img 
            src="/frieren.jpg" 
            alt="Hero Background" 
            className="w-full h-full object-cover blur-sm opacity-30 scale-110"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#111016] via-[#111016]/60 to-transparent" />
        </div>
        
        <div className="relative z-10 p-8 h-full flex flex-col justify-end">
          <div className="max-w-4xl">
            <div className="flex items-center gap-2 mb-4">
              <span className="px-2 py-0.5 rounded bg-[rgba(248,73,130,0.14)] border border-[rgba(248,73,130,0.25)] text-[10px] font-bold text-[#F84982] uppercase tracking-wider">
                Resuming
              </span>
              <span className="text-xs text-[#B8B2BE]">Last watched 2 hours ago</span>
            </div>
            <h1 className="text-5xl font-black text-[#F4F1F5] mb-2 tracking-tight italic uppercase">
              Frieren: Beyond Journey's End
            </h1>
            <p className="text-[#B8B2BE] text-lg max-w-2xl mb-6 line-clamp-2">
              An elf and her companions quest to the resting place of souls, reflecting on the brevity of human life and the impact of the heroes who preceded them.
            </p>
            <div className="flex items-center gap-4">
              <button className="flex items-center gap-2 bg-[#F84982] hover:bg-[#F84982]/90 text-[#1A0710] px-6 py-3 rounded-md font-bold transition-colors">
                <Play className="w-5 h-5 fill-current" />
                Continue Ep. 19
              </button>
              <button className="flex items-center gap-2 bg-[#25212C] hover:bg-[#2B2633] text-[#F4F1F5] px-6 py-3 rounded-md font-bold border border-[#302B38] transition-all">
                Anime Details
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="p-8 space-y-10">
        {/* Statistics Grid */}
        <section>
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-xl font-bold text-[#F4F1F5] flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-[#F84982]" />
              Personal Analytics
            </h2>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {MOCK_STATS.map((stat, idx) => (
              <StatCard key={idx} {...stat} />
            ))}
          </div>
        </section>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-10">
          {/* Main Content Area */}
          <div className="lg:col-span-2 space-y-10">
            {/* Currently Watching */}
            <section>
              <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-3">
                  <h2 className="text-xl font-bold text-[#F4F1F5]">Currently Watching</h2>
                  <span className="px-2 py-0.5 rounded-full bg-[#25212C] text-[10px] font-bold text-[#8A8494] border border-[#302B38]">
                    {MOCK_ANIME.filter(a => a.status === 'Watching').length} ACTIVE
                  </span>
                </div>
                <button type="button" aria-label="Add anime to your list" className="p-2 rounded-full bg-[#1D1A23] border border-[#302B38] text-[#F84982] hover:bg-[#25212C] transition-colors">
                  <Plus className="w-4 h-4" />
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                {MOCK_ANIME.map(anime => (
                  <AnimeCard key={anime.id} anime={anime} />
                ))}
              </div>
            </section>

            {/* Achievements */}
            <section>
              <div className="flex items-center justify-between mb-6">
                <h2 className="text-xl font-bold text-[#F4F1F5] flex items-center gap-2">
                  <Sparkles className="w-5 h-5 text-[#F84982]" />
                  Recent Achievements
                </h2>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {MOCK_ACHIEVEMENTS.map(achievement => (
                  <AchievementCard key={achievement.id} achievement={achievement} />
                ))}
              </div>
            </section>

            {/* Discovery Section */}
            <section>
              <div className="flex items-center justify-between mb-6">
                <h2 className="text-xl font-bold text-[#F4F1F5]">Discovery</h2>
                <div className="flex gap-2">
                  <button type="button" aria-pressed="true" className="text-xs text-[#F84982] font-bold border-b-2 border-[#F84982] pb-1 cursor-pointer">Trending</button>
                  <button type="button" className="text-xs text-[#8A8494] font-bold hover:text-[#B8B2BE] pb-1 cursor-pointer transition-colors">Seasonal</button>
                  <button type="button" className="text-xs text-[#8A8494] font-bold hover:text-[#B8B2BE] pb-1 cursor-pointer transition-colors">Popular</button>
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                {MOCK_ANIME.map(anime => (
                  <div key={`discovery-${anime.id}`} className="group cursor-pointer">
                    <div className="aspect-[3/4] rounded-lg overflow-hidden border border-[#302B38] mb-2">
                      <img
                        src={anime.coverImage}
                        alt={anime.title}
                        className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                      />
                    </div>
                    <h4 className="text-xs font-semibold text-[#B8B2BE] group-hover:text-[#F84982] transition-colors line-clamp-1">{anime.title}</h4>
                    <p className="text-[10px] text-[#8A8494]">{anime.matchReason ?? `${anime.genres[0]} • ${anime.rating} ★`}</p>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Sidebar Area */}
          <div className="space-y-10">
            <section className="bg-[#17151D] border border-[#302B38] rounded-lg p-6">
              <WatchHistory history={MOCK_HISTORY} />
            </section>

            <section className="bg-[#1D1A23] border border-[#302B38] rounded-lg p-6 relative overflow-hidden group">
              <div className="absolute top-0 right-0 w-32 h-32 bg-[#F84982]/5 rounded-full -translate-y-1/2 translate-x-1/2 blur-2xl group-hover:bg-[#F84982]/10 transition-colors" />
              <h3 className="text-sm font-bold text-[#F4F1F5] uppercase tracking-wider mb-4">Pro Tip</h3>
              <p className="text-sm text-[#B8B2BE] leading-relaxed relative z-10">
                You've watched 12 episodes this week. You're just 3 episodes away from a new "Binge Master" badge!
              </p>
              <button className="mt-4 text-[11px] font-bold text-[#F84982] uppercase tracking-widest hover:underline">
                View Progression →
              </button>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
};

function App() {
  return (
    <div className="flex h-screen bg-[#111016] text-[#F4F1F5] overflow-hidden">
      <Sidebar />
      <Dashboard />
    </div>
  );
}

export default App;
