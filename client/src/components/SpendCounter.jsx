const usd = (n) => `$${n.toFixed(2)}`;

// Today's spend against today's cap. With more than one company the total across all of them
// (CONTRACTS.md M.4) sits on a small second line; it is always in the hover title.
export default function SpendCounter({ spend, companies }) {
  if (!spend) return null;
  const today = Number(spend.today_usd) || 0;
  const cap = Number(spend.cap_usd) || 0;
  const hasTotal = spend.total_cap_usd != null && Number.isFinite(Number(spend.total_cap_usd));
  const total = hasTotal ? Number(spend.total_today_usd) || 0 : 0;
  const totalCap = hasTotal ? Number(spend.total_cap_usd) || 0 : 0;
  const toneOf = (r) => (r >= 1 ? 'is-over' : r >= 0.8 ? 'is-near' : '');
  const own = cap > 0 ? today / cap : 0;
  const all = totalCap > 0 ? total / totalCap : 0;
  const several = hasTotal && (Number(companies?.count) || 0) > 1;
  // One line: it warns for whichever cap is closer. Two lines: each warns for its own.
  const tone = toneOf(several ? own : Math.max(own, all));
  const totalTone = toneOf(all);
  const title = hasTotal
    ? `This company today: ${usd(today)} of ${usd(cap)}. All your companies together: ${usd(total)} of ${usd(totalCap)}.`
    : "Spent today against today's cap";
  return (
    <div className={`spend mono ${tone} ${several ? 'has-total' : ''}`} title={title}>
      <span className="spend-row">
        <span className="spend-label">Today</span>
        <span className="spend-num">{usd(today)} / {usd(cap)}</span>
      </span>
      {several && (
        <span className={`spend-total ${totalTone}`}>
          <span className="spend-label">All companies</span>
          <span className="spend-total-num">{usd(total)} / {usd(totalCap)}</span>
        </span>
      )}
    </div>
  );
}
