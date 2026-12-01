export const RUNGS = ['shadow', 'copilot', 'solo', 'silent'];
export const RUNG_LABEL = { shadow: 'Shadow', copilot: 'Co-pilot', solo: 'Solo', silent: 'Silent' };

// Four pips: shadow lights one, co-pilot two, solo three, silent four.
export function RungPips({ rung }) {
  const lit = Math.max(RUNGS.indexOf(rung), 0) + 1;
  return (
    <span className="pips" role="img" aria-label={`${RUNG_LABEL[rung] || rung}, rung ${lit} of 4`}>
      {RUNGS.map((r, i) => (
        <span key={r} className={`pip ${i < lit ? 'is-lit' : ''}`} />
      ))}
    </span>
  );
}

function AgentRow({ agent, open, onOpen }) {
  const running = agent.status === 'running';
  const rungs = agent.rungs || [];
  // The line under the name says what the agent does; rung labels repeat the type only when there are several.
  const generalist = rungs.some((r) => r.type_key === 'general');
  const typeLabel = agent.type?.label || (!generalist && rungs.length === 1 ? rungs[0].type_label : null);
  const showTypeOnRung = rungs.length > 1;
  return (
    // The whole row opens the agent's settings with a click; its name is the button for the keyboard.
    <li className={`agent-row ${running ? 'is-running' : ''} ${onOpen ? 'is-openable' : ''} ${open ? 'is-open' : ''}`} onClick={onOpen}>
      <span className="agent-sq" aria-hidden="true">
        {running && <span className="agent-ping" />}
      </span>
      <div className="agent-main">
        {onOpen ? (
          <button
            type="button"
            className="agent-name agent-open"
            aria-expanded={Boolean(open)}
            aria-label={`${agent.name}: settings`}
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
          >
            {agent.name}
          </button>
        ) : (
          <div className="agent-name">{agent.name}</div>
        )}
        <div className="agent-sub">
          {running ? (
            <span className="agent-busy mono">Working</span>
          ) : agent.specialist && typeLabel ? (
            <span>Specialist, {typeLabel.toLowerCase()}</span>
          ) : typeLabel ? (
            <span>{typeLabel}</span>
          ) : (
            <span>Takes handed-off tasks</span>
          )}
        </div>
      </div>
      <span className="agent-track" aria-hidden="true">
        {running && <span className="agent-dot" />}
      </span>
      <ul className="agent-rungs">
        {rungs.map((r) => (
          <li key={r.type_key} className="agent-rung">
            <RungPips rung={r.rung} />
            <span className="rung-label mono">
              {showTypeOnRung && r.type_label ? `${r.type_label}, ` : ''}
              {RUNG_LABEL[r.rung] || r.rung}
            </span>
            {r.streak > 0 && <span className="rung-streak">{r.streak} in a row untouched</span>}
          </li>
        ))}
      </ul>
    </li>
  );
}

// "New agent" shows under the list only when the server says the owner may make one (Roster open,
// not the High Signal sample).
export default function Agents({ agents, chiefName, openId, onOpen, canMakeAgent = false, newOpen = false, onNewAgent }) {
  const canMake = Boolean(canMakeAgent && onNewAgent);
  if (!agents.length && !canMake) return null;
  return (
    <section className="agents" aria-label="Agents">
      <div className="agents-stem" aria-hidden="true" />
      <div className="agents-box">
        <div className="agents-head mono">Working for {chiefName || 'Chief'}</div>
        <ul className="agent-list">
          {agents.map((a) => (
            <AgentRow key={a.id} agent={a} open={openId === a.id} onOpen={onOpen ? () => onOpen(a.id) : undefined} />
          ))}
        </ul>
        {canMake && (
          <button
            type="button"
            className={`btn-link mono agents-new ${newOpen ? 'is-on' : ''}`}
            aria-expanded={Boolean(newOpen)}
            onClick={onNewAgent}
          >
            New agent
          </button>
        )}
      </div>
    </section>
  );
}
