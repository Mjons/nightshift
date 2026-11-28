import { Node, AgentSquare } from '../components/Node.jsx';
import ChatBox from '../components/ChatBox.jsx';
import LockedCard from '../components/LockedCard.jsx';

// The quiet map: You and Chief joined by a thin line, Chief's latest line, and the one text box.
export default function MapView({
  state,
  chiefLine,
  ownerLine,
  onSend,
  chiefRef,
  youRef,
  landKey,
  briefChip,
  historyCount,
  historyOpen,
  onToggleHistory,
  drawer,
}) {
  const { stage, chief, me, tasks } = state;
  const chiefName = chief?.name || '';
  const named = Boolean(chiefName);
  const drafting = stage === 'drafting';
  const pending = Boolean(state.chat_pending);

  const mode = stage === 'name_chief' ? 'name' : stage === 'ask' ? 'ask' : drafting ? 'wait' : 'chat';
  const waitingText = drafting ? `${chiefName} is drafting the brief` : pending ? `${chiefName} is replying` : '';

  const drafted = (tasks?.needs_you || 0) + (tasks?.done || 0);
  const total = tasks?.total || 0;
  const inFlight = (tasks?.queued || 0) + (tasks?.running || 0);
  const showCounter = total > 0 && (stage === 'working' || stage === 'results');
  const dots = stage === 'working' || (tasks?.running || 0) > 0 ? Math.min(Math.max(inFlight, 1), 3) : 0;
  const allDone = total > 0 && inFlight === 0 && (tasks?.blocked || 0) === 0;

  return (
    <div className={`map stage-${stage}`}>
      <div className="map-sky" aria-hidden="true" />

      {state.show_load_map_card && (
        <div className="map-corner">
          <LockedCard title="Tomorrow: your Load Map" hint="Unlocks after your first brief is done." />
        </div>
      )}

      <div className="map-field">
        <div className={`link ${named ? 'is-lit' : 'is-dim'}`} key={named ? 'lit' : 'dim'} aria-hidden="true" />

        {dots > 0 && (
          <div className="dots" aria-hidden="true">
            {Array.from({ length: dots }, (_, i) => (
              <span key={i} className="task-dot" style={{ animationDelay: `${i * 0.9}s` }} />
            ))}
          </div>
        )}

        {showCounter && (
          <div className={`counter mono ${allDone ? 'is-done' : ''}`} role="status">
            <AgentSquare size={9} /> {drafted} of {total} drafted
            {tasks.failed > 0 ? `, ${tasks.failed} failed` : ''}
            {tasks.blocked > 0 ? `, ${tasks.blocked} waiting` : ''}
          </div>
        )}

        <div className="slot slot-you">
          <Node ref={youRef} kind="you" label="You" name={me?.name} pulseKey={landKey} />
        </div>
        {ownerLine && <p className="owner-line">{ownerLine}</p>}

        {briefChip && (
          <button type="button" className="chip brief-chip" onClick={briefChip.onOpen} title="Open the brief">
            <span className="mono chip-kicker">Brief</span>
            <span className="chip-text">{briefChip.label}</span>
          </button>
        )}
        <div className="slot slot-chief">
          <Node ref={chiefRef} kind="chief" label="Chief" name={chiefName} dim={!named} status={drafting ? 'drafting' : chief?.status} />
        </div>
        <div className="chief-say">
          <div className="chief-line" aria-live="polite">
            {drafting ? (
              <span className="thinking mono">drafting the brief<span className="ellipsis" aria-hidden="true" /></span>
            ) : pending ? (
              <span className="thinking mono">thinking<span className="ellipsis" aria-hidden="true" /></span>
            ) : chiefLine ? (
              <p className="bubble">{chiefLine}</p>
            ) : null}
          </div>
          {(drafting || pending) && chiefLine && <p className="bubble is-quiet">{chiefLine}</p>}
          {historyCount > 0 && (
            <button type="button" className="btn-link mono history-toggle" aria-expanded={historyOpen} onClick={onToggleHistory}>
              {historyOpen ? 'Hide conversation' : `Conversation (${historyCount})`}
            </button>
          )}
        </div>
      </div>

      {drawer}

      <div className="map-bottom">
        <ChatBox
          key={mode === 'name' ? 'name' : 'talk'}
          mode={mode}
          chiefName={chiefName}
          disabled={pending}
          waitingText={waitingText}
          onSubmit={onSend}
        />
      </div>
    </div>
  );
}
