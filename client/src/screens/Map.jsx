import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Node, AgentSquare } from '../components/Node.jsx';
import ChatBox from '../components/ChatBox.jsx';
import LockedCard from '../components/LockedCard.jsx';
import OfferCard from '../components/OfferCard.jsx';
import Agents from '../components/Agents.jsx';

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
  offer,
  agents = [],
  phase0Locked,
  onOfferDone,
  openAgentId,
  onOpenAgent,
  canMakeAgent = false,
  newAgentOpen = false,
  onNewAgent,
}) {
  const { stage, chief, me, tasks } = state;
  const chiefName = chief?.name || '';
  const named = Boolean(chiefName);
  const drafting = stage === 'drafting';
  const pending = Boolean(state.chat_pending);

  const asking = stage === 'ask' || (Boolean(state.day_question_open) && !drafting);
  const mode = stage === 'name_chief' ? 'name' : asking ? 'ask' : drafting ? 'wait' : 'chat';
  // Once Chief has an offer or agents to show, the You and Chief stage gets shorter to make room below.
  const compact = Boolean(offer) || agents.length > 1;
  const waitingText = drafting ? `${chiefName} is drafting the brief` : pending ? `${chiefName} is replying` : '';

  const drafted = (tasks?.needs_you || 0) + (tasks?.done || 0);
  const total = tasks?.total || 0;
  const inFlight = (tasks?.queued || 0) + (tasks?.running || 0);
  const showCounter = total > 0 && (stage === 'working' || stage === 'results');
  const dots = stage === 'working' || (tasks?.running || 0) > 0 ? Math.min(Math.max(inFlight, 1), 3) : 0;
  const allDone = total > 0 && inFlight === 0 && (tasks?.blocked || 0) === 0;

  // Chief's bubble must never run past the bottom of the You and Chief band, where the agents
  // and offers start. The band grows to fit the reply (pushing what is below down) up to about
  // 40% of the window; past that the reply scrolls inside the bubble, with a fade that says
  // there is more.
  const fieldRef = useRef(null);
  const sayRef = useRef(null);
  const bubbleRef = useRef(null);
  const [bubbleMore, setBubbleMore] = useState(false);
  const checkMore = useCallback(() => {
    const b = bubbleRef.current;
    setBubbleMore(Boolean(b) && b.scrollHeight - b.scrollTop - b.clientHeight > 2);
  }, []);
  useLayoutEffect(() => {
    const field = fieldRef.current;
    const say = sayRef.current;
    if (!field || !say) return undefined;
    const fit = () => {
      const toggle = say.querySelector('.history-toggle');
      const below = toggle ? toggle.offsetHeight + 8 : 0;
      const gap = 16;
      // The height every bubble in the stack wants, uncapped: the reply's full text plus the
      // bubble's padding and border, and the quiet earlier line while Chief is thinking.
      let want = 0;
      say.querySelectorAll('.bubble').forEach((b) => {
        const inner = b.querySelector('.bubble-scroll');
        const cs = getComputedStyle(b);
        const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth);
        want += (inner ? inner.scrollHeight + pad : b.scrollHeight) + 8;
      });
      const thinking = say.querySelector('.thinking');
      if (thinking) want += thinking.offsetHeight + 8;
      const cap = Math.max(160, Math.round(window.innerHeight * 0.4));
      // Grow the band so the bubble fits up to the cap. min-height beats the compact band's
      // fixed height, and the map scrolls if the window is short.
      field.style.minHeight = `${Math.ceil(say.offsetTop + Math.min(want, cap) + below + gap)}px`;
      const room = field.clientHeight - say.offsetTop - below - gap;
      say.style.setProperty('--say-max', `${Math.max(Math.floor(room), 64)}px`);
      checkMore();
    };
    fit();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(field);
    ro?.observe(say);
    window.addEventListener('resize', fit);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', fit);
      field.style.minHeight = '';
    };
  }, [checkMore, compact, chiefLine, historyCount, pending, drafting]);
  // A new reply starts at its top.
  useLayoutEffect(() => {
    if (bubbleRef.current) bubbleRef.current.scrollTop = 0;
    checkMore();
  }, [chiefLine, checkMore]);

  return (
    <div className={`map stage-${stage} ${compact ? 'is-compact' : ''}`}>
      <div className="map-sky" aria-hidden="true" />

      {phase0Locked && state.show_load_map_card && (
        <div className="map-corner">
          <LockedCard title="Tomorrow: your Load Map" hint="Unlocks after your first brief is done." />
        </div>
      )}

      <div className="map-scroll">
      <div className="map-field" ref={fieldRef}>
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
          <Node
            ref={chiefRef}
            kind="chief"
            label="Chief"
            name={chiefName}
            dim={!named}
            status={drafting ? 'drafting' : chief?.status}
            // Chief's settings open from Chief itself, once it has a name.
            onOpen={named && onOpenAgent && chief?.id ? () => onOpenAgent(chief.id) : undefined}
            open={Boolean(chief?.id) && openAgentId === chief.id}
          />
        </div>
        <div className="chief-say" ref={sayRef}>
          <div className="chief-line" aria-live="polite">
            {drafting ? (
              <span className="thinking mono">drafting the brief<span className="ellipsis" aria-hidden="true" /></span>
            ) : pending ? (
              <span className="thinking mono">thinking<span className="ellipsis" aria-hidden="true" /></span>
            ) : chiefLine ? (
              <p className="bubble">
                <span
                  className={`bubble-scroll ${bubbleMore ? 'has-more' : ''}`}
                  ref={bubbleRef}
                  tabIndex={bubbleMore ? 0 : undefined}
                  onScroll={checkMore}
                >
                  {chiefLine}
                </span>
              </p>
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

      {(offer || agents.length > 0 || canMakeAgent) && (
        <div className="map-lower">
          {offer && <OfferCard key={offer.id} offer={offer} chiefName={chiefName} chiefRef={chiefRef} onDone={onOfferDone} />}
          <Agents
            agents={agents}
            chiefName={chiefName}
            openId={openAgentId}
            onOpen={onOpenAgent}
            canMakeAgent={canMakeAgent}
            newOpen={newAgentOpen}
            onNewAgent={onNewAgent}
          />
        </div>
      )}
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
