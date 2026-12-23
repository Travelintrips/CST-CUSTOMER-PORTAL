export function readServiceWorkloadCount(summary: unknown): number | null {
  if (!Array.isArray(summary)) return null;
  let total = 0;
  for (const item of summary) {
    if (!item || !Number.isSafeInteger(item.pending) || item.pending < 0) return null;
    total += item.pending;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export function ServiceWorkloadBadge({ count }: { count: number | null }) {
  if (count === null) return (
    <span className="ml-auto text-amber-400 text-[10px]" title="Jumlah antrean tidak tersedia" aria-label="Jumlah antrean tidak tersedia">—</span>
  );
  if (count === 0) return null;
  return <span className="ml-auto bg-amber-500 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full min-w-5 text-center">{count}</span>;
}
