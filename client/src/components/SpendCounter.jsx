export default function SpendCounter({ spend }) {
  if (!spend) return null;
  const today = Number(spend.today_usd) || 0;
  const cap = Number(spend.cap_usd) || 0;
  const ratio = cap > 0 ? today / cap : 0;
  const tone = ratio >= 1 ? 'is-over' : ratio >= 0.8 ? 'is-near' : '';
  return (
    <div className={`spend mono ${tone}`} title="Spent today against today's cap">
      <span className="spend-label">Today</span>
      <span className="spend-num">${today.toFixed(2)} / ${cap.toFixed(2)}</span>
    </div>
  );
}
