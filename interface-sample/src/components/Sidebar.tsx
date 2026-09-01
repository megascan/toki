import { Home, Library, BarChart3, Trophy, Search, LogOut } from 'lucide-react';
import { cn } from '../utils/cn';

interface NavItemProps {
  icon: React.ElementType;
  label: string;
  active?: boolean;
}

const NavItem = ({ icon: Icon, label, active }: NavItemProps) => (
  <button
    type="button"
    aria-current={active ? 'page' : undefined}
    className={cn(
      "w-full h-10 flex items-center gap-3 px-3 rounded-md transition-colors duration-150 group",
      active
        ? "bg-[rgba(248,73,130,0.10)] text-[#F84982]"
        : "text-[#B8B2BE] hover:bg-[#25212C] hover:text-[#F4F1F5]"
    )}
  >
    <Icon className={cn(
      "w-5 h-5 shrink-0 transition-colors",
      active ? "text-[#F84982]" : "text-[#8A8494] group-hover:text-[#F4F1F5]"
    )} />
    <span className="text-sm font-medium">{label}</span>
  </button>
);

export const Sidebar = () => {
  return (
    <aside className="w-60 h-screen bg-[#17151D] border-r border-[#302B38] flex flex-col shrink-0 py-6 px-3">
      <div className="mb-8 flex items-center gap-3 px-1">
        <div className="w-10 h-10 rounded-lg bg-[#F84982] flex items-center justify-center">
          <Library className="w-6 h-6 text-[#1A0710]" />
        </div>
        <span className="text-lg font-black tracking-tight text-[#F4F1F5] uppercase italic">Toki</span>
      </div>

      <nav className="flex-1 w-full space-y-1" aria-label="Main">
        <NavItem icon={Home} label="Home" active />
        <NavItem icon={Library} label="Library" />
        <NavItem icon={BarChart3} label="Stats" />
        <NavItem icon={Trophy} label="Rank" />
        <NavItem icon={Search} label="Search" />
      </nav>

      <div className="w-full flex items-center justify-between gap-2 px-1 pt-4 border-t border-[#302B38]">
        <div
          className="w-9 h-9 rounded-full bg-[#25212C] border border-[#302B38] flex items-center justify-center text-sm font-bold text-[#B8B2BE]"
          role="img"
          aria-label="Profile: Felix"
        >
          F
        </div>

        <button
          type="button"
          aria-label="Log out"
          className="p-2 text-[#8A8494] hover:text-[#E95C73] transition-colors rounded-md"
        >
          <LogOut className="w-5 h-5" />
        </button>
      </div>
    </aside>
  );
};
