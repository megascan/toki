import { Star, MoreVertical } from 'lucide-react';
import { Anime } from '../types/anime';
import { motion } from 'framer-motion';

interface AnimeCardProps {
  anime: Anime;
}

export const AnimeCard = ({ anime }: AnimeCardProps) => {
  const hasTotal = anime.totalEpisodes > 0;
  const progress = hasTotal ? (anime.episodesWatched / anime.totalEpisodes) * 100 : 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
      className="group bg-[#1D1A23] border border-[#302B38] rounded-lg overflow-hidden transition-colors duration-200 hover:bg-[#25212C]"
    >
      <div className="relative aspect-[3/4] overflow-hidden">
        <img
          src={anime.coverImage}
          alt={anime.title}
          className="w-full h-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
        />
        <div className="absolute top-2 right-2">
          <button
            type="button"
            aria-label={`More options for ${anime.title}`}
            className="p-1.5 rounded-full bg-[#111016]/90 text-[#B8B2BE] hover:text-[#F4F1F5] transition-colors"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
        </div>
        {anime.status === 'Watching' && (
          <div className="absolute bottom-2 left-2 px-2 py-0.5 rounded bg-[#111016]/90 text-[10px] font-bold text-[#F84982] uppercase tracking-wider">
            Watching
          </div>
        )}
      </div>

      <div className="p-4">
        <div className="mb-2">
          <h3 className="text-sm font-semibold text-[#F4F1F5] line-clamp-1 group-hover:text-[#F84982] transition-colors">
            {anime.title}
          </h3>
          <p className="text-[11px] text-[#8A8494] mt-0.5">{anime.studio} • {anime.year}</p>
        </div>

        <div className="space-y-2">
          <div className="flex justify-between items-end">
            <span className="text-[11px] text-[#B8B2BE]">
              Episode <span className="text-[#F4F1F5] font-medium">{anime.episodesWatched}</span> / {hasTotal ? anime.totalEpisodes : '?'}
            </span>
            <div className="flex items-center gap-1 text-[11px] text-[#B8B2BE]">
              <Star className="w-3 h-3 text-[#E7B65C] fill-[#E7B65C]" />
              <span>{anime.rating}</span>
            </div>
          </div>

          <div className="w-full h-1 bg-[#302B38] rounded-full overflow-hidden">
            <div
              className="h-full bg-[#F84982] transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      </div>
    </motion.div>
  );
};
