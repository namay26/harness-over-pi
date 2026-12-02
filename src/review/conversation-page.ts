export const conversationScript = `
const traceOpen = new Map();
let conversationKey = '';

// Pair tool lifecycle events without displaying tool arguments or outputs.
function traceRows(events, state) {
  const rows = [];
  for (const event of events) {
    const name = (event.message || event.type).split(' · ')[0];
    const key = (event.role || '') + ' ' + name;
    if (!event.type.startsWith('tool.')) {
      const label = event.type === 'stage.changed' ? 'Stage: ' + (event.stage || event.message || 'Working')
        : event.type === 'files.changed' ? 'Updated ' + (event.files?.length || 0) + ' files' : event.type;
      rows.push({ name: label, role: event.role, at: event.at, status: 'complete', event });
      continue;
    }
    let row = event.type === 'tool.started' ? undefined : rows.find(item => item.key === key && item.status === 'running');
    if (!row) {
      row = { key, name, role: event.role, at: event.at, status: 'running', event };
      rows.push(row);
    }
    row.status = event.type === 'tool.failed' ? 'failed' : event.type === 'tool.completed' ? 'complete' : 'running';
    row.event = event;
  }
  for (const row of rows) if (row.status === 'running' && !(state.chatBusy??state.busy)) row.status = 'stopped';
  return rows;
}

// Render one collapsible group of observed execution steps.
function traceGroup(events, state) {
  const id = 'trace-' + events[0].id;
  const rows = traceRows(events, state);
  const active = rows.some(row => row.status === 'running');
  const failed = rows.some(row => row.status === 'failed');
  const group = node('details', 'trace');
  group.dataset.traceId = id;
  group.open = traceOpen.has(id) ? traceOpen.get(id) : active;
  group.addEventListener('toggle', () => traceOpen.set(id, group.open));
  const summary = node('summary');
  const count = rows.filter(row => row.event.type.startsWith('tool.')).length;
  summary.append(node('span', '', count ? count + ' tool call' + (count === 1 ? '' : 's') : 'Build progress'),
    node('span', 'trace-state', active ? 'Working' : failed ? 'Needs attention' : 'View steps'));
  group.append(summary);
  const list = node('ol');
  for (const row of rows) {
    const item = node('li', 'trace-row ' + row.status);
    const mark = node('span', 'trace-mark', row.status === 'running' ? '◌' : row.status === 'failed' ? '!' : row.status === 'stopped' ? '–' : '✓');
    mark.setAttribute('aria-label', row.status);
    const body = node('div');
    body.append(node('div', 'trace-name', row.name));
    const role = row.role === 'spec' ? 'Planner' : row.role ? row.role[0].toUpperCase() + row.role.slice(1) : 'Harness';
    const detail = row.status === 'running' ? 'Running' : row.status === 'failed' ? 'Failed'
      : row.status === 'stopped' ? 'Stopped' : row.event.files?.join(', ') || 'Completed';
    body.append(node('div', 'trace-detail', role + ' · ' + detail));
    item.append(mark, body, node('time', 'trace-time', new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    list.append(item);
  }
  group.append(list);
  return group;
}

// Offer editable starter prompts without submitting a request automatically.
function emptyConversation() {
  const empty = node('div', 'empty-chat');
  empty.append(node('div','welcome-symbol','✦'),node('span','welcome-eyebrow','FROM IDEA TO SOMETHING REAL'),node('strong', '', 'What will you build today?'),
    node('p', '', 'Start with an idea. We’ll plan it together and bring it to life.'));
  const suggestions = node('div', 'suggestions');
  for (const [label, prompt] of [
    ['A private notes app', 'Build a personal notes app with Supabase authentication and private notes.'],
    ['Plan a dashboard', 'Help me plan a dashboard for my project.'],
    ['A library tracker', 'Build a library tracker with private accounts, books and reading status.'],
  ]) {
    const button = node('button', '', label);
    button.type = 'button';
    button.dataset.suggestion = prompt;
    suggestions.append(button);
  }
  const connect = node('button','connect-start','Connect Supabase & Vercel →');connect.type='button';connect.addEventListener('click',()=>el('open-connections').click());
  empty.append(suggestions,connect,node('small','muted','Connect your tools now, or start with an idea.'));
  return empty;
}

// Interleave messages and bounded execution traces while preserving the user's reading position.
function renderConversation(state) {
  const messages = state.conversation || [];
  const traces = (state.events || []).filter(event => event.type.startsWith('tool.')
    || ['stage.changed', 'files.changed', 'deployment.updated'].includes(event.type));
  const key = JSON.stringify([messages, traces, state.chatBusy??state.busy]);
  if (key === conversationKey) return;
  conversationKey = key;
  const area = el('conversation');
  const follow = area.scrollHeight - area.scrollTop - area.clientHeight < 100;
  const scroll = area.scrollTop;
  for (const detail of area.querySelectorAll('.trace')) traceOpen.set(detail.dataset.traceId, detail.open);
  if (!messages.length && !traces.length) {
    area.replaceChildren(emptyConversation());
    return;
  }
  area.replaceChildren();
  const entries = [...messages.map((message, index) => ({ message, at: message.at, index })),
    ...traces.map((event, index) => ({ event, at: event.at, index: messages.length + index }))]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.index - b.index);
  let group = [];
  const flush = () => {
    if (group.length) { area.append(traceGroup(group, state)); group = []; }
  };
  for (const entry of entries) {
    if (entry.event) { group.push(entry.event); continue; }
    flush();
    const message = entry.message;
    const item = node('article', 'message ' + message.role);
    item.append(node('div', 'message-label', message.role === 'user' ? 'You' : message.role === 'assistant' ? 'Builder' : 'System'),
      node('div', 'message-body', message.text));
    area.append(item);
  }
  flush();
  area.scrollTop = follow ? area.scrollHeight : scroll;
  const retained = new Set([...area.querySelectorAll('.trace')].map(detail => detail.dataset.traceId));
  for (const id of traceOpen.keys()) if (!retained.has(id)) traceOpen.delete(id);
}

el('conversation').addEventListener('click', event => {
  const button = event.target.closest('[data-suggestion]');
  if (button) { el('message').value = button.dataset.suggestion; el('message').focus(); }
});
`;
