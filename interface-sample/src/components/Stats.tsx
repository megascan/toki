import { Achievement, UserStatItem } from '../types/anime';
import { CheckCircle, Trophy, Zap, type LucideIcon } from 'lucide-react';

export const StatCard = ({ label, value }: UserStatItem) => (
  <div className="bg-[#1D1A23] border border-[#302B38] p-5 rounded-lg">
    <p className="text-3xl font-bold text-[#F4F1F5] mb-1">{value}</p>
    <p className="text-[12px] text-[#8A8494] font-medium uppercase tracking-wider">{label}</p>
  </div>
);

const ACHIEVEMENT_ICONS: Record<string, LucideIcon> = {
  Zap,
  CheckCircle,
  Trophy,
};

export const AchievementCard = ({ achievement }: { achievement: Achievement }) => {
  const Icon = ACHIEVEMENT_ICONS[achievement.icon] ?? Trophy;

  return (
    <div className="bg-[#1D1A23] border border-[#302B38] p-4 rounded-lg flex items-center gap-4 group hover:border-[#F84982]/30 transition-colors">
      <div className="w-12 h-12 rounded-full bg-[rgba(248,73,130,0.10)] flex items-center justify-center shrink-0">
        <Icon className="w-6 h-6 text-[#F84982]" />
      </div>
      <div>
        <div className="flex items-center gap-2">
          <h4 className="text-[10px] font-bold text-[#F84982] uppercase tracking-widest">{achievement.title}</h4>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#25212C] text-[#B8B2BE] border border-[#302B38]">
            {achievement.value}
          </span>
        </div>
        <p className="text-sm font-semibold text-[#F4F1F5] mt-0.5">{achievement.description}</p>
      </div>
    </div>
  );
};
