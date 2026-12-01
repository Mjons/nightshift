import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, subscribe } from './api.js';
import Setup from './screens/Setup.jsx';
import Login from './screens/Login.jsx';
import MapView from './screens/Map.jsx';
import BriefCard from './components/BriefCard.jsx';
import Inbox from './components/Inbox.jsx';
import ItemDetail from './components/DraftPage.jsx';
import Thread from './components/Thread.jsx';
import Activity from './components/Activity.jsx';
import Drafts from './components/Drafts.jsx';
import AgentSettings from './components/AgentSettings.jsx';
import NewAgent from './components/NewAgent.jsx';
import SpendCounter from './components/SpendCounter.jsx';
import LoadMap from './components/LoadMap.jsx';
import Scoreboard from './components/Scoreboard.jsx';
import Keyring from './components/Keyring.jsx';
import LockedCard from './components/LockedCard.jsx';
import DevClock from './components/DevClock.jsx';
import { ClaudeChip, ClaudePanel } from './components/Claude.jsx';
import ProfileMenu from './components/Profile.jsx';
import { Moon, PersonDot } from './components/Node.jsx';
import { setServerNow } from './time.js';
import { reducedMotion } from './motion.js';
import { startGoogleSignIn, takeGoogleResult } from './google.js';

const DAY_QUESTION = "What did you do yesterday that you shouldn't have?";
const WIDE_QUERY = '(min-width: 1200px)';

function useMedia(query) {
  const get = () => typeof window !== 'undefined' && Boolean(window.matchMedia?.(query).matches);
  const [match, setMatch] = useState(get);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return undefined;
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

// Agents earn their place on the map by doing work. State has no per-agent task count, so this
// reads the signs it does carry: a specialist, a run in progress, a rung or streak, a draft in
// Needs You, a score, or (for the Drafter) a handed-off Load Map item no specialist covers.
function visibleAgents(state, items) {
  const agents = Array.isArray(state.agents) ? state.agents : [];
  if (!agents.length) return [];
  const inboxNames = new Set(items.map((i) => i.body?.agent_name).filter(Boolean));
  const scored = new Set((state.score?.by_agent || []).filter((a) => a.n > 0).map((a) => a.agent_id));
  const specialistTypes = new Set(agents.filter((a) => a.specialist && a.type?.key).map((a) => a.type.key));
  const drafterWork = (state.load_map?.items || []).some(
    (i) => (i.state === 'handed_off' || i.state === 'done') && i.type_key && i.type_key !== 'applicant_review' && !specialistTypes.has(i.type_key),
  );
  return agents.filter(
    (a) =>
      a.specialist ||
      a.custom ||
      a.status === 'running' ||
      (a.tasks_done || 0) > 0 ||
      (a.rungs || []).some((r) => r.streak > 0 || (r.rung && r.rung !== 'shadow')) ||
      inboxNames.has(a.name) ||
      scored.has(a.id) ||
      (state.worker?.id === a.id && (state.tasks?.total || 0) > 0) ||
      (!a.specialist && !a.type && drafterWork),
  );
}

// May the owner make their own agent? The one place State is read for it (the work slice, beside `agents`).
const canMakeAgent = (state) => state?.can_make_agent === true;

const GATE_STAGES = new Set(['setup', 'login']);
const CLAUDE_AUTO_KEY = 'ns_claude_panel_auto';

// sessionStorage can throw (private windows, storage off). Losing it only means the panel may open again.
function sessionFlag(key, value) {
  try {
    if (value === undefined) return window.sessionStorage.getItem(key);
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
  return null;
}
const LIVE_STAGES = new Set(['drafting', 'working']);
// Coming back from Google's sign-in (/?google=connected or a reason): read once, when the app loads.
const GOOGLE_BACK = takeGoogleResult();

export default function App() {
  const [state, setState] = useState(null);
  const [offline, setOffline] = useState('');
  const [messages, setMessages] = useState([]);
  const [items, setItems] = useState([]);
  const [openItemId, setOpenItemId] = useState(null);
  const [openItem, setOpenItem] = useState(null);
  const [viewBrief, setViewBrief] = useState(null);
  const [drawer, setDrawer] = useState(null); // 'thread' | 'activity' | 'drafts' | 'agent' | 'new_agent' | null
  const [agentId, setAgentId] = useState(null); // whose settings the 'agent' drawer shows
  const [inboxDuringReview, setInboxDuringReview] = useState(false);
  const [holdBrief, setHoldBrief] = useState(null);
  const [version, setVersion] = useState(0);
  const [landKey, setLandKey] = useState(0);
  const wide = useMedia(WIDE_QUERY);
  const [claudeOpen, setClaudeOpen] = useState(false);
  const [connectInfo, setConnectInfo] = useState(null);
  const [googleNote, setGoogleNote] = useState(GOOGLE_BACK);
  const claudeChipRef = useRef(null);
  const closeClaude = useCallback(() => setClaudeOpen(false), []);
  // Agent settings open where the agent already is (Chief on the map, a row under Working for).
  // Clicking the same agent again closes them.
  const agentIdRef = useRef(null);
  const drawerRef = useRef(null);
  drawerRef.current = drawer;
  agentIdRef.current = agentId;
  const closeAgent = useCallback(() => {
    setDrawer((d) => (d === 'agent' ? null : d));
  }, []);
  const openAgent = useCallback((id) => {
    if (drawerRef.current === 'agent' && agentIdRef.current === id) {
      setDrawer(null);
      return;
    }
    setAgentId(id);
    setDrawer('agent');
  }, []);
  // New agent opens in the same place, one panel at a time. Pressing it again closes it.
  const closeNewAgent = useCallback(() => {
    setDrawer((d) => (d === 'new_agent' ? null : d));
  }, []);
  const toggleNewAgent = useCallback(() => {
    setDrawer((d) => (d === 'new_agent' ? null : 'new_agent'));
  }, []);

  const chiefRef = useRef(null);
  const youRef = useRef(null);
  const openItemIdRef = useRef(null);
  openItemIdRef.current = openItemId;
  const draftedRef = useRef(null);
  const prevModules = useRef(null);
  // The company this tab is showing. When State names another one (a switch here or in another
  // tab, or the current one got archived), everything local is reset (CONTRACTS.md M.7).
  const companyIdRef = useRef(null);

  // Forget everything that belongs to the company on screen: open item, drafts, drawers, panels.
  const resetLocal = useCallback(() => {
    setMessages([]);
    setItems([]);
    setOpenItemId(null);
    openItemIdRef.current = null;
    setOpenItem(null);
    setViewBrief(null);
    setDrawer(null);
    setAgentId(null);
    setInboxDuringReview(false);
    setHoldBrief(null);
    setClaudeOpen(false);
    setConnectInfo(null);
    draftedRef.current = null;
    prevModules.current = null;
  }, []);

  // Refetch everything the current view needs. Calls that overlap are folded into one follow-up run.
  const inflight = useRef(null);
  const again = useRef(false);
  const refresh = useCallback(async () => {
    if (inflight.current) {
      again.current = true;
      return inflight.current;
    }
    const run = (async () => {
      do {
        again.current = false;
        try {
          const s = await api.state();
          setServerNow(s.now);
          setOffline('');
          const coId = s.company?.id ?? null;
          if (coId != null) {
            if (companyIdRef.current != null && companyIdRef.current !== coId) resetLocal();
            companyIdRef.current = coId;
          }
          if (GATE_STAGES.has(s.stage)) {
            setState(s);
            continue;
          }
          const needsInbox = s.modules?.needs_you === 'unlocked';
          const itemId = openItemIdRef.current;
          const [t, inbox, detail] = await Promise.all([
            api.thread().catch(() => null),
            needsInbox ? api.inbox().catch(() => null) : Promise.resolve({ items: [] }),
            itemId ? api.inboxItem(itemId).catch(() => null) : Promise.resolve(null),
          ]);
          setState(s);
          if (t) setMessages(t.messages || []);
          if (inbox) setItems(inbox.items || []);
          if (detail && openItemIdRef.current === itemId) setOpenItem(detail);

          // A draft landing on You gets a small pulse.
          const drafted = (s.tasks?.needs_you || 0) + (s.tasks?.done || 0);
          if (draftedRef.current != null && drafted > draftedRef.current) setLandKey((k) => k + 1);
          draftedRef.current = drafted;
        } catch (err) {
          setOffline(err.message || 'Could not reach Nightshift.');
        }
      } while (again.current);
      setVersion((v) => v + 1);
    })();
    inflight.current = run;
    try {
      await run;
    } finally {
      inflight.current = null;
    }
  }, [resetLocal]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const stage = state?.stage;
  const authed = Boolean(stage) && !GATE_STAGES.has(stage);

  // Live updates while signed in. A stream belongs to the company its session had when it opened
  // (CONTRACTS.md M.3), so it is reopened whenever the company changes.
  const companyId = authed ? state?.company?.id ?? null : null;
  useEffect(() => {
    if (!authed) return undefined;
    return subscribe(() => refresh());
  }, [authed, companyId, refresh]);

  // Coming back to this tab: another tab may have switched company (M.7), so look again.
  useEffect(() => {
    if (!authed) return undefined;
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authed, refresh]);

  // Slow polling in case the stream drops while something is running.
  const live = LIVE_STAGES.has(stage) || Boolean(state?.chat_pending) || (state?.tasks?.running || 0) > 0;
  useEffect(() => {
    if (!live && !offline) return undefined;
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [live, offline, refresh]);

  // A module the owner just unlocked scrolls into view with a short glow, wherever its column put it.
  useEffect(() => {
    const mods = state?.modules;
    if (!mods) return;
    const prev = prevModules.current;
    prevModules.current = mods;
    if (!prev) return;
    // The Drafts list lives in a drawer: earning it (or asking Chief for it) opens the drawer.
    if (mods.drafts === 'unlocked' && prev.drafts !== 'unlocked') {
      setDrawer('drafts');
      return;
    }
    const panels = { scoreboard: '.scoreboard', keyring: '.keyring', load_map: '.loadmap' };
    const fresh = Object.keys(panels).find((m) => mods[m] === 'unlocked' && prev[m] !== 'unlocked');
    if (!fresh) return;
    requestAnimationFrame(() => {
      const el = document.querySelector(panels[fresh]);
      if (!el) return;
      el.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
      el.classList.add('is-new');
      setTimeout(() => el.classList.remove('is-new'), 1800);
    });
  }, [state?.modules]);

  // Not signed in or blocked (and not in test mode): the Claude panel opens by itself, once per session.
  const claudeState = authed ? state?.claude?.state : null;
  const claudeTest = Boolean(state?.claude?.test_mode);
  useEffect(() => {
    if (!claudeState || claudeTest) return;
    if (claudeState !== 'not_signed_in' && claudeState !== 'blocked') return;
    if (sessionFlag(CLAUDE_AUTO_KEY)) return;
    sessionFlag(CLAUDE_AUTO_KEY, '1');
    setClaudeOpen(true);
  }, [claudeState, claudeTest]);

  // Leaving the review stage resets the "peek at inbox" toggle.
  useEffect(() => {
    if (stage !== 'brief_review') setInboxDuringReview(false);
  }, [stage]);

  const offer = state?.offer || null;
  const dayQuestionOpen = Boolean(state?.day_question_open);
  const chiefLine = useMemo(() => {
    // While the daily question is open, Chief's bubble holds the question.
    if (dayQuestionOpen) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.author_type !== 'member' && m.body && !m.meta?.offer_id && /\?\s*$/.test(m.body)) return m.body;
      }
      return DAY_QUESTION;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.author_type === 'member' || !m.body) continue;
      // The open offer has its own card; do not say it twice.
      if (offer && m.meta?.offer_id && m.meta.offer_id === offer.id) return null;
      return m.body;
    }
    if (stage === 'ask') return DAY_QUESTION;
    return null;
  }, [messages, stage, offer, dayQuestionOpen]);

  const ownerLine = useMemo(() => {
    const last = messages[messages.length - 1];
    return last && last.author_type === 'member' ? last.body : null;
  }, [messages]);

  const openItemById = useCallback(async (id) => {
    setOpenItemId(id);
    setOpenItem(null);
    try {
      const d = await api.inboxItem(id);
      if (openItemIdRef.current === id) setOpenItem(d);
    } catch {
      setOpenItemId(null);
    }
  }, []);

  const resolve = useCallback(
    async (id, payload) => {
      await api.resolve(id, payload);
      setOpenItemId(null);
      setOpenItem(null);
      await refresh();
    },
    [refresh],
  );

  const send = useCallback(
    async (text) => {
      if (stage === 'name_chief') await api.nameChief(text);
      else await api.message(text);
      await refresh();
    },
    [stage, refresh],
  );

  const openBrief = useCallback(
    async (id) => {
      if (state?.brief?.id === id && state.brief.state === 'draft') {
        setInboxDuringReview(false);
        setOpenItemId(null);
        setViewBrief(null);
        return;
      }
      try {
        const d = await api.brief(id);
        setOpenItemId(null);
        setViewBrief(d.brief);
      } catch {
        /* the toggle simply does nothing if the brief is gone */
      }
    },
    [state],
  );

  async function signOut() {
    try {
      await api.logout();
    } catch {
      /* signing out locally is enough */
    }
    resetLocal();
    companyIdRef.current = null;
    sessionFlag(CLAUDE_AUTO_KEY, null);
    refresh();
  }

  // Connect or Reconnect Google: off to Google's sign-in, back to "/" afterwards.
  const connectGoogle = useCallback(async () => {
    try {
      await startGoogleSignIn();
    } catch (err) {
      setGoogleNote({ ok: false, text: err.message });
    }
  }, []);

  // After a switch (or a new company, or archiving the current one) the session is on another
  // company: start clean and fetch it all again. The stream reopens when State's company.id moves.
  const afterSwitch = useCallback(async () => {
    resetLocal();
    await refresh();
  }, [resetLocal, refresh]);

  if (!state) {
    return (
      <div className="boot" role="status">
        {offline ? <p className="form-error">{offline} Retrying.</p> : <Moon size={36} className="boot-moon" />}
      </div>
    );
  }

  if (stage === 'setup') {
    return (
      <Shell state={state} offline={offline}>
        <Setup onDone={refresh} />
      </Shell>
    );
  }
  if (stage === 'login') {
    return (
      <Shell state={state} offline={offline}>
        <Login companyName={state.company?.name} onDone={refresh} />
      </Shell>
    );
  }

  const brief = state.brief;
  const inboxUnlocked = state.modules?.needs_you === 'unlocked';
  const inboxVisible = inboxUnlocked && (items.length > 0 || stage === 'working' || stage === 'results');
  const inboxOpenCount = items.filter((i) => i.state === 'open').length;
  const chiefName = state.chief?.name || 'Chief';
  const phase1 = 'next_locked' in state;

  let panel = null;
  const reviewBrief = holdBrief || (stage === 'brief_review' && !inboxDuringReview ? brief : null);
  if (reviewBrief) {
    panel = (
      <BriefCard
        key={`draft-${reviewBrief.id}`}
        brief={reviewBrief}
        redLines={state.company?.red_lines}
        onRedLinesSaved={refresh}
        chiefName={chiefName}
        chiefRef={chiefRef}
        emerge
        inboxOpen={inboxOpenCount}
        onShowInbox={() => setInboxDuringReview(true)}
        onConfirmStart={() => setHoldBrief(reviewBrief)}
        onConfirmed={() => {
          setHoldBrief(null);
          refresh();
        }}
      />
    );
  } else if (openItemId && openItem?.item) {
    panel = (
      <ItemDetail
        key={openItem.item.id}
        // The detail endpoint returns each attached action with where it stands now; prefer that
        // over the snapshot stored in the item body when it was opened.
        item={Array.isArray(openItem.actions) && openItem.actions.length
          ? { ...openItem.item, body: { ...(openItem.item.body || {}), actions: openItem.actions } }
          : openItem.item}
        task={openItem.task}
        google={state.google || null}
        onBack={() => {
          setOpenItemId(null);
          setOpenItem(null);
        }}
        onResolve={resolve}
      />
    );
  } else if (viewBrief) {
    const fresh = brief && brief.id === viewBrief.id ? brief : viewBrief;
    panel = (
      <BriefCard
        key={`view-${fresh.id}-${fresh.state}`}
        brief={fresh}
        redLines={state.company?.red_lines}
        onRedLinesSaved={refresh}
        chiefName={chiefName}
        chiefRef={chiefRef}
        emerge
        onClose={() => setViewBrief(null)}
      />
    );
  }

  // Right zone in list mode: Needs You, Keyring, the next locked module.
  const rightList = [];
  if (inboxVisible || (stage === 'brief_review' && inboxDuringReview)) {
    rightList.push(
      <Inbox
        key="inbox"
        items={items}
        stage={stage}
        tasks={state.tasks}
        onOpen={openItemById}
        onShowBrief={stage === 'brief_review' ? () => setInboxDuringReview(false) : null}
        actionsBlocked={state.keyring ? 0 : state.actions_blocked || 0}
      />,
    );
  }
  if (state.keyring) {
    rightList.push(<Keyring key="keyring" keyring={state.keyring} actionsBlocked={state.actions_blocked || 0} onChanged={refresh} />);
  }
  // The next locked module shows once the owner has seen real work come back (Phase 0's gate).
  if (phase1 && state.next_locked && state.show_load_map_card) {
    rightList.push(
      <LockedCard key="locked" title={state.next_locked.title} hint={state.next_locked.hint} open />,
    );
  }

  // Left zone: Load Map and Scoreboard, each only once unlocked.
  // The Scoreboard is short and holds the offline afternoon, so it sits above the longer Load Map.
  const leftList = [];
  if (state.score) {
    leftList.push(
      <Scoreboard key="score" score={state.score} boss={state.boss} bossAvailable={Boolean(state.boss_available)} onChanged={refresh} />,
    );
  }
  if (state.load_map) {
    leftList.push(<LoadMap key="loadmap" loadMap={state.load_map} onChanged={refresh} onOpenBrief={openBrief} />);
  }

  // Wide: three zones. Narrower: the map plus one side column (focus panel, or right then left).
  let leftZone = null;
  let rightZone = null;
  if (wide) {
    leftZone = leftList.length ? leftList : null;
    rightZone = panel ? [panel] : rightList.length ? rightList : null;
  } else {
    // While the offline afternoon runs, its countdown comes first.
    const bossFirst = state.boss?.state === 'running';
    const side = panel ? [panel] : bossFirst ? [...leftList, ...rightList] : [...rightList, ...leftList];
    rightZone = side.length ? side : null;
  }

  const briefChip =
    brief && (brief.state === 'confirmed' || brief.state === 'completed') && !holdBrief && !viewBrief
      ? { label: brief.goal || 'Brief', onOpen: () => setViewBrief(brief) }
      : null;

  // The Drafts list: no link on screen until the module is unlocked.
  const draftsUnlocked = state.modules?.drafts === 'unlocked';

  const makeAgent = canMakeAgent(state);
  // A new agent: fetch the map again, then open its settings where the form was.
  const agentCreated = async (id) => {
    await refresh();
    if (id) {
      setAgentId(id);
      setDrawer('agent');
    } else {
      setDrawer(null);
    }
  };

  const drawerNode =
    drawer === 'thread' ? (
      <Thread messages={messages} onClose={() => setDrawer(null)} onOpenBrief={openBrief} />
    ) : drawer === 'activity' ? (
      <Activity version={version} onClose={() => setDrawer(null)} />
    ) : drawer === 'drafts' && draftsUnlocked ? (
      <Drafts version={version} openId={openItemId} onOpen={openItemById} onClose={() => setDrawer(null)} />
    ) : drawer === 'agent' && agentId ? (
      <AgentSettings key={agentId} agentId={agentId} version={version} onClose={closeAgent} onChanged={refresh} />
    ) : drawer === 'new_agent' && makeAgent ? (
      <NewAgent onClose={closeNewAgent} onCreated={agentCreated} />
    ) : null;

  // Activity is worth a look only once the owner has answered and things started happening.
  const showActivity = state.modules?.briefs === 'unlocked';
  const openAgentId = drawer === 'agent' ? agentId : null;
  const agentsShown = visibleAgents(state, items);

  return (
    <Shell
      state={state}
      offline={offline}
      onClockMoved={refresh}
      onGoogle={connectGoogle}
      notice={googleNote}
      onCloseNotice={() => setGoogleNote(null)}
      claude={
        state.claude ? (
          <ClaudeChip
            claude={state.claude}
            open={claudeOpen}
            chipRef={claudeChipRef}
            onToggle={() => setClaudeOpen((o) => !o)}
          />
        ) : null
      }
      claudePanel={
        claudeOpen && state.claude ? (
          <ClaudePanel
            claude={state.claude}
            onClose={closeClaude}
            onChanged={refresh}
            connectInfo={connectInfo}
            setConnectInfo={setConnectInfo}
            returnFocusRef={claudeChipRef}
          />
        ) : null
      }
      tools={
        <>
          {showActivity && (
            <button
              type="button"
              className={`btn-link mono ${drawer === 'activity' ? 'is-on' : ''}`}
              aria-expanded={drawer === 'activity'}
              onClick={() => setDrawer(drawer === 'activity' ? null : 'activity')}
            >
              Activity
            </button>
          )}
          {draftsUnlocked && (
            <button
              type="button"
              className={`btn-link mono ${drawer === 'drafts' ? 'is-on' : ''}`}
              aria-expanded={drawer === 'drafts'}
              onClick={() => setDrawer(drawer === 'drafts' ? null : 'drafts')}
            >
              Drafts
            </button>
          )}
        </>
      }
      profile={
        <ProfileMenu
          name={state.account?.name || state.me?.name || ''}
          elsewhere={Number(state.companies?.needs_you_elsewhere) || 0}
          currentId={state.company?.id ?? null}
          google={state.google || null}
          onOpen={closeClaude}
          onSwitched={afterSwitch}
          onChanged={refresh}
          onSignOut={signOut}
        />
      }
    >
      <main className={`work ${leftZone ? 'has-left' : ''} ${rightZone ? 'has-right' : ''}`}>
        {leftZone && (
          <div className="zone zone-left" aria-label="Your load and score">
            {leftZone}
          </div>
        )}
        <MapView
          state={state}
          chiefLine={chiefLine}
          ownerLine={ownerLine}
          onSend={send}
          chiefRef={chiefRef}
          youRef={youRef}
          landKey={landKey}
          briefChip={briefChip}
          historyCount={messages.length}
          historyOpen={drawer === 'thread'}
          onToggleHistory={() => setDrawer(drawer === 'thread' ? null : 'thread')}
          drawer={drawerNode}
          offer={offer}
          agents={agentsShown}
          phase0Locked={!phase1}
          onOfferDone={refresh}
          openAgentId={openAgentId}
          onOpenAgent={openAgent}
          canMakeAgent={makeAgent}
          newAgentOpen={drawer === 'new_agent'}
          onNewAgent={toggleNewAgent}
        />
        {rightZone && <div className="panel zone zone-right">{rightZone}</div>}
      </main>
    </Shell>
  );
}

function Shell({ state, offline, tools, children, onClockMoved, claude, claudePanel, profile, onGoogle, notice, onCloseNotice }) {
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <PersonDot size={10} />
            <span className="brand-line" />
            <Moon size={12} />
          </span>
          <span className="brand-name">Nightshift</span>
          {/* Before setup the name is only the seeded row's, so it waits until the owner has named the company. */}
          {state.stage !== 'setup' && state.company?.name && <CompanyLine company={state.company} google={state.google} onGoogle={onGoogle} />}
        </div>
        <div className="topbar-right">
          {claude}
          {state.simulate && (
            <span className="sim-banner mono" title="Agents are not really running. Results are scripted for testing.">
              Simulated
            </span>
          )}
          {state.dev_clock && <DevClock onMoved={onClockMoved} />}
          {state.day != null && <span className="day-count mono">Day {state.day}</span>}
          {state.spend && <SpendCounter spend={state.spend} companies={state.companies} />}
          {tools}
          {profile}
        </div>
      </header>
      {state.auth?.warning && (
        <div className="auth-warning" role="note">{state.auth.warning}</div>
      )}
      {offline && <div className="offline-bar" role="alert">{offline} Retrying.</div>}
      {notice && (
        <div className={`google-note ${notice.ok ? '' : 'is-bad'}`} role="status">
          <span>{notice.text}</span>
          <button type="button" className="btn-link mono" onClick={onCloseNotice}>Close</button>
        </div>
      )}
      {claudePanel}
      {children}
    </div>
  );
}

// The company's name, then a quiet line: the folder agents read, whether web search is on and,
// once Google is open for the company, its account or the one button it needs.
function CompanyLine({ company, google = null, onGoogle }) {
  const hasMeta = company.folder != null || company.web_search != null;
  // The default folder of a blank company is Nightshift's own workspace; the sample's default is its project folder.
  const folder =
    company.folder_is_default && company.template !== 'highsignal' ? 'Nightshift workspace' : shortPath(company.folder) || 'Nightshift workspace';
  return (
    <div className="brand-co">
      <span className="brand-company mono" title={company.description || undefined}>{company.name}</span>
      {hasMeta && (
        <span className="brand-meta">
          <span className="brand-folder" title={company.folder ? `Agents read ${company.folder}` : undefined}>
            Reads {folder}
          </span>
          <span className="brand-sep" aria-hidden="true">·</span>
          <span className={company.web_search ? 'is-on' : ''}>Web search {company.web_search ? 'on' : 'off'}</span>
          {google?.status === 'connected' && (
            <>
              <span className="brand-sep" aria-hidden="true">·</span>
              <span className="brand-google is-on" title={`Drafts can go to the Gmail drafts and Drive of ${google.account_email}. Nothing is ever sent.`}>
                Google: {google.account_email}
              </span>
            </>
          )}
          {google?.status === 'needs_reconnect' && (
            <>
              <span className="brand-sep" aria-hidden="true">·</span>
              <button type="button" className="btn-link brand-google-btn is-warn" onClick={onGoogle} title="Google asks you to sign in again">
                Reconnect Google
              </button>
            </>
          )}
          {google?.unlocked && (google.status === 'none' || google.status === 'disconnected') && (
            <>
              <span className="brand-sep" aria-hidden="true">·</span>
              <button type="button" className="btn-link brand-google-btn" onClick={onGoogle}>
                Connect Google
              </button>
            </>
          )}
        </span>
      )}
    </div>
  );
}

// A long path keeps its last two folders, which say the most: ...\Clubs\Downtown Hoops
function shortPath(p) {
  if (!p || p.length <= 32) return p;
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length > 2 ? `...${sep}${parts.slice(-2).join(sep)}` : p;
}
