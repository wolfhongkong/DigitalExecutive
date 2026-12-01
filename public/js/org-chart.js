import { $, icon, node } from './dom.js';
import { app } from './state.js';
import { api, clearError, run } from './core.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ORG_NODE = { width: 188, height: 62, gapX: 28, gapY: 76, margin: 32 };
let orgSelection;
let orgDrag;
function svgNode(tag, attributes = {}, content) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (content !== undefined) element.textContent = content;
  return element;
}
function executiveName(id) { return app.state.executives.find(item => item.id === id)?.name || 'Unknown executive'; }
function relationshipSentence(item) {
  return `${executiveName(item.fromId)} ${app.state.relationshipTypes[item.type].label} ${executiveName(item.toId)}`;
}
function clip(value, length) { return value.length > length ? `${value.slice(0, length - 1)}…` : value; }
// Reporting lines form trees placed side by side; executives outside any reporting line wrap in a row below.
function orgLayout() {
  const { width, height, gapX, gapY, margin } = ORG_NODE;
  const ids = new Set(app.state.executives.map(item => item.id));
  const reports = app.state.relationships.filter(item => item.type === 'reports_to' && ids.has(item.fromId) && ids.has(item.toId));
  const manager = new Map(reports.map(item => [item.fromId, item.toId]));
  const children = new Map();
  for (const item of reports) children.set(item.toId, [...(children.get(item.toId) || []), item.fromId]);
  const byName = (a, b) => executiveName(a).localeCompare(executiveName(b));
  for (const list of children.values()) list.sort(byName);
  const span = id => Math.max(width, (children.get(id) || []).reduce((sum, child, index) => sum + span(child) + (index ? gapX : 0), 0));
  const positions = new Map();
  const place = (id, left, depth) => {
    const total = span(id);
    positions.set(id, { x: left + (total - width) / 2, y: margin + depth * (height + gapY) });
    let offset = left + (total - (children.get(id) || []).reduce((sum, child, index) => sum + span(child) + (index ? gapX : 0), 0)) / 2;
    for (const child of children.get(id) || []) {
      place(child, offset, depth + 1);
      offset += span(child) + gapX;
    }
  };
  const roots = app.state.executives.map(item => item.id).filter(id => !manager.has(id) && children.has(id)).sort(byName);
  let left = margin;
  for (const root of roots) {
    place(root, left, 0);
    left += span(root) + gapX * 2;
  }
  const loose = app.state.executives.map(item => item.id).filter(id => !positions.has(id)).sort(byName);
  const treeBottom = positions.size ? Math.max(...[...positions.values()].map(point => point.y)) + height + gapY : margin;
  const columns = Math.max(4, Math.floor((left - margin) / (width + gapX)) || 0);
  loose.forEach((id, index) => positions.set(id, {
    x: margin + (index % columns) * (width + gapX), y: treeBottom + Math.floor(index / columns) * (height + gapX),
  }));
  const points = [...positions.values()];
  return {
    positions, looseStart: loose.length && positions.size > loose.length ? treeBottom : null,
    width: Math.max(...points.map(point => point.x), 0) + width + margin,
    height: Math.max(...points.map(point => point.y), 0) + height + margin,
  };
}
// Where the line between two node centres leaves the node rectangle.
function nodeBoundary(box, toward) {
  const centre = { x: box.x + ORG_NODE.width / 2, y: box.y + ORG_NODE.height / 2 };
  const dx = toward.x - centre.x, dy = toward.y - centre.y;
  const scale = 1 / Math.max(Math.abs(dx) / (ORG_NODE.width / 2 + 4), Math.abs(dy) / (ORG_NODE.height / 2 + 4), 1e-9);
  return { x: centre.x + dx * scale, y: centre.y + dy * scale };
}
function edgePath(item, positions, bend) {
  const from = positions.get(item.fromId), to = positions.get(item.toId);
  const { width, height } = ORG_NODE;
  if (item.type === 'reports_to') {
    const top = { x: to.x + width / 2, y: to.y + height }, bottom = { x: from.x + width / 2, y: from.y };
    const middle = top.y + (bottom.y - top.y) / 2;
    return `M${top.x} ${top.y} V${middle} H${bottom.x} V${bottom.y}`;
  }
  const start = nodeBoundary(from, { x: to.x + width / 2, y: to.y + height / 2 });
  const end = nodeBoundary(to, { x: from.x + width / 2, y: from.y + height / 2 });
  // Same-row links arc beneath the cards so they never pass behind a card in between.
  if (from.y === to.y) {
    const right = to.x > from.x;
    const a = { x: from.x + width * (right ? 0.75 : 0.25), y: from.y + height };
    const b = { x: to.x + width * (right ? 0.25 : 0.75), y: to.y + height };
    const depth = Math.min(ORG_NODE.gapY + 20, 30 + Math.abs(b.x - a.x) * 0.12 + Math.abs(bend) / 2);
    return `M${a.x} ${a.y} Q${(a.x + b.x) / 2} ${a.y + depth} ${b.x} ${b.y}`;
  }
  const length = Math.hypot(end.x - start.x, end.y - start.y) || 1;
  const control = {
    x: (start.x + end.x) / 2 - (end.y - start.y) / length * bend,
    y: (start.y + end.y) / 2 + (end.x - start.x) / length * bend,
  };
  return `M${start.x} ${start.y} Q${control.x} ${control.y} ${end.x} ${end.y}`;
}
function renderOrgChart() {
  const svg = $('#org-chart');
  const layout = orgLayout();
  const { width, height } = ORG_NODE;
  svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
  svg.setAttribute('width', layout.width);
  svg.setAttribute('height', layout.height);
  const defs = svgNode('defs');
  for (const type of ['dotted_line', 'advises', 'selected']) {
    const marker = svgNode('marker', { id: `org-arrow-${type}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
    marker.append(svgNode('path', { d: 'M0 0 L10 5 L0 10 z', class: `org-arrow ${type}` }));
    defs.append(marker);
  }
  const children = [defs];
  if (layout.looseStart !== null) {
    children.push(svgNode('text', { x: ORG_NODE.margin, y: layout.looseStart - 14, class: 'org-section-label' }, 'Not in a reporting line'));
  }
  const pairCount = new Map();
  const edges = svgNode('g', { class: 'org-edges' });
  for (const item of app.state.relationships) {
    if (!layout.positions.has(item.fromId) || !layout.positions.has(item.toId)) continue;
    const pair = [item.fromId, item.toId].sort().join('|');
    const index = pairCount.get(pair) || 0;
    pairCount.set(pair, index + 1);
    const bend = (index % 2 ? -1 : 1) * (36 + Math.floor(index / 2) * 26);
    const d = edgePath(item, layout.positions, bend);
    const selected = orgSelection?.relationshipId === item.id;
    const group = svgNode('g', { class: `org-link${selected ? ' selected' : ''}`, tabindex: 0, role: 'button', 'data-relationship': item.id, 'aria-label': relationshipSentence(item) });
    const arrow = ['dotted_line', 'advises'].includes(item.type) ? { 'marker-end': `url(#org-arrow-${selected ? 'selected' : item.type})` } : {};
    group.append(svgNode('title', {}, relationshipSentence(item)), svgNode('path', { d, class: 'org-hit' }), svgNode('path', { d, class: `org-edge ${item.type}`, ...arrow }));
    edges.append(group);
  }
  const nodes = svgNode('g', { class: 'org-nodes' });
  for (const executive of app.state.executives) {
    const point = layout.positions.get(executive.id);
    const group = svgNode('g', {
      class: `org-node${executive.id === app.executiveId ? ' current' : ''}${orgSelection?.fromId === executive.id ? ' source' : ''}`,
      transform: `translate(${point.x} ${point.y})`, tabindex: 0, role: 'button', 'data-executive': executive.id,
      'aria-label': `${executive.name}, ${executive.role}. Press Enter to start a connection.`,
    });
    group.append(
      svgNode('title', {}, `${executive.name} · ${executive.role}`),
      svgNode('rect', { width, height, rx: 10 }),
      svgNode('text', { x: 14, y: 26, class: 'org-name' }, clip(executive.name, 22)),
      svgNode('text', { x: 14, y: 45, class: 'org-role' }, clip(executive.role, 28)),
      svgNode('circle', { cx: width / 2, cy: height, r: 5, class: 'org-handle' }),
    );
    nodes.append(group);
  }
  children.push(edges, nodes);
  svg.replaceChildren(...children);
}
function renderRelationshipList() {
  const list = $('#relationship-list');
  list.replaceChildren(...app.state.relationships.map(item => {
    const row = node('li', orgSelection?.relationshipId === item.id ? 'selected' : '');
    const swatch = svgNode('svg', { viewBox: '0 0 24 10', 'aria-hidden': 'true' });
    swatch.append(svgNode('path', { d: 'M1 5 H23', class: `org-edge ${item.type}` }));
    const remove = node('button', 'tool-button');
    remove.type = 'button';
    remove.title = 'Remove connection';
    remove.setAttribute('aria-label', `Remove connection: ${relationshipSentence(item)}`);
    remove.append(icon('Trash2'));
    remove.addEventListener('click', run(() => removeRelationship(item.id)));
    row.append(swatch, node('span', '', relationshipSentence(item)), remove);
    return row;
  }));
  $('#no-relationships').hidden = app.state.relationships.length > 0;
}
function renderRelationshipForm() {
  const options = () => app.state.executives.map(executive => {
    const option = node('option', '', executive.name);
    option.value = executive.id;
    return option;
  });
  for (const id of ['#relationship-from', '#relationship-to']) {
    const previous = $(id).value;
    $(id).replaceChildren(...options());
    if (app.state.executives.some(executive => executive.id === previous)) $(id).value = previous;
  }
  if (!$('#relationship-type').options.length) {
    $('#relationship-type').replaceChildren(...Object.entries(app.state.relationshipTypes).map(([value, type]) => {
      const option = node('option', '', type.label);
      option.value = value;
      return option;
    }));
  }
  if ($('#relationship-from').value === $('#relationship-to').value && app.state.executives.length > 1) {
    $('#relationship-to').value = app.state.executives.find(executive => executive.id !== $('#relationship-from').value).id;
  }
}
function renderOrg() {
  renderOrgChart();
  renderRelationshipList();
  renderRelationshipForm();
}
function hideOrgPopover() {
  $('#org-popover').hidden = true;
  orgSelection = undefined;
}
function showOrgPopover(point, content) {
  const popover = $('#org-popover');
  popover.replaceChildren(...content);
  popover.hidden = false;
  const canvas = $('#org-canvas');
  const box = canvas.getBoundingClientRect();
  popover.style.left = `${Math.max(8, Math.min(point.x - box.left + canvas.scrollLeft, canvas.scrollLeft + canvas.clientWidth - popover.offsetWidth - 8))}px`;
  popover.style.top = `${Math.max(8, Math.min(point.y - box.top + canvas.scrollTop + 12, canvas.scrollTop + canvas.clientHeight - popover.offsetHeight - 8))}px`;
  popover.querySelector('button')?.focus();
}
function popoverButton(label, action, className = '') {
  const button = node('button', className, label);
  button.type = 'button';
  button.addEventListener('click', run(action));
  return button;
}
function reportingAllowed(fromId, toId) {
  const manager = new Map(app.state.relationships.filter(item => item.type === 'reports_to').map(item => [item.fromId, item.toId]));
  if (manager.has(fromId)) return false;
  for (let current = toId; current; current = manager.get(current)) if (current === fromId) return false;
  return true;
}
function connectionChoices(fromId, toId, point) {
  const from = executiveName(fromId), to = executiveName(toId);
  const choices = [
    [fromId, toId, 'reports_to'], [toId, fromId, 'reports_to'], [fromId, toId, 'dotted_line'],
    [fromId, toId, 'advises'], [toId, fromId, 'advises'], [fromId, toId, 'works_with'],
  ].filter(([a, b, type]) => (type !== 'reports_to' || reportingAllowed(a, b)) && !app.state.relationships.some(item => item.type === type &&
    (item.fromId === a && item.toId === b || app.state.relationshipTypes[type].symmetric && item.fromId === b && item.toId === a)));
  orgSelection = { fromId };
  renderOrgChart();
  showOrgPopover(point, [
    node('strong', '', `Connect ${from} and ${to}`),
    ...choices.map(([a, b, type]) => popoverButton(relationshipSentence({ fromId: a, toId: b, type }), () => addRelationship(a, b, type))),
    ...(choices.length ? [] : [node('p', 'hint', 'These executives already have every relationship type.')]),
    popoverButton('Cancel', () => { hideOrgPopover(); renderOrgChart(); }, 'org-cancel'),
  ]);
}
function relationshipActions(id, point) {
  const item = app.state.relationships.find(relationship => relationship.id === id);
  if (!item) return;
  orgSelection = { relationshipId: id };
  renderOrgChart();
  renderRelationshipList();
  showOrgPopover(point, [
    node('strong', '', relationshipSentence(item)),
    popoverButton('Remove connection', () => removeRelationship(id), 'danger'),
    popoverButton('Cancel', () => { hideOrgPopover(); renderOrg(); }, 'org-cancel'),
  ]);
}
async function addRelationship(fromId, toId, type) {
  const created = await api('relationships', 'POST', { fromId, toId, type });
  app.state.relationships = [...app.state.relationships, created];
  hideOrgPopover();
  renderOrg();
}
async function removeRelationship(id) {
  await api(`relationships/${encodeURIComponent(id)}`, 'DELETE');
  app.state.relationships = app.state.relationships.filter(item => item.id !== id);
  hideOrgPopover();
  renderOrg();
}
function chartPoint(event) {
  const matrix = $('#org-chart').getScreenCTM().inverse();
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
  return { x: point.x, y: point.y };
}
function nodeAt(event) {
  return document.elementFromPoint(event.clientX, event.clientY)?.closest?.('.org-node');
}
function layoutCentre(id) {
  const point = orgLayout().positions.get(id);
  return { x: point.x + ORG_NODE.width / 2, y: point.y + ORG_NODE.height / 2 };
}
function finishDrag(event) {
  if (!orgDrag) return;
  const { fromId, line, moved } = orgDrag;
  orgDrag = undefined;
  line.remove();
  const target = event.type === 'pointerup' ? nodeAt(event) : null;
  for (const item of document.querySelectorAll('.org-node.target, .org-node.source')) item.classList.remove('target', 'source');
  if (target && target.dataset.executive !== fromId) connectionChoices(fromId, target.dataset.executive, { x: event.clientX, y: event.clientY });
  else if (!moved) {
    $('#relationship-from').value = fromId;
    renderRelationshipForm();
  }
}
export function initOrgChart() {
  $('#open-org-chart').addEventListener('click', () => {
    clearError();
    hideOrgPopover();
    renderOrg();
    $('#org-dialog').showModal();
  });
  $('#org-dialog').addEventListener('close', () => { hideOrgPopover(); orgDrag = undefined; });
  $('#org-chart').addEventListener('pointerdown', event => {
    const source = event.target.closest('.org-node');
    if (event.button !== 0 || !source) return;
    event.preventDefault();
    hideOrgPopover();
    const start = layoutCentre(source.dataset.executive);
    const line = svgNode('path', { class: 'org-draft', d: `M${start.x} ${start.y} L${start.x} ${start.y}` });
    $('#org-chart').append(line);
    orgDrag = { fromId: source.dataset.executive, start, line, moved: false };
    source.classList.add('source');
    $('#org-chart').setPointerCapture(event.pointerId);
  });
  $('#org-chart').addEventListener('pointermove', event => {
    if (!orgDrag) return;
    const point = chartPoint(event);
    orgDrag.moved ||= Math.hypot(point.x - orgDrag.start.x, point.y - orgDrag.start.y) > 6;
    orgDrag.line.setAttribute('d', `M${orgDrag.start.x} ${orgDrag.start.y} L${point.x} ${point.y}`);
    const target = nodeAt(event);
    for (const item of document.querySelectorAll('.org-node.target')) if (item !== target) item.classList.remove('target');
    if (target && target.dataset.executive !== orgDrag.fromId) target.classList.add('target');
  });
  $('#org-chart').addEventListener('pointerup', finishDrag);
  $('#org-chart').addEventListener('pointercancel', finishDrag);
  $('#org-chart').addEventListener('click', event => {
    const link = event.target.closest('.org-link');
    if (link) relationshipActions(link.dataset.relationship, { x: event.clientX, y: event.clientY });
  });
  // Keyboard: Enter on one executive, then Enter on another, opens the same choices as dragging.
  $('#org-chart').addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key)) return;
    const link = event.target.closest('.org-link');
    const target = event.target.closest('.org-node');
    if (!link && !target) return;
    event.preventDefault();
    const box = event.target.getBoundingClientRect();
    const point = { x: box.left + box.width / 2, y: box.bottom };
    if (link) return relationshipActions(link.dataset.relationship, point);
    const id = target.dataset.executive;
    if (orgSelection?.fromId && orgSelection.fromId !== id) return connectionChoices(orgSelection.fromId, id, point);
    orgSelection = orgSelection?.fromId === id ? undefined : { fromId: id };
    renderOrgChart();
    $(`.org-node[data-executive="${CSS.escape(id)}"]`)?.focus();
  });
  $('#org-dialog').addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('#org-popover').hidden) {
      event.preventDefault();
      hideOrgPopover();
      renderOrg();
    }
  });
  $('#relationship-form').addEventListener('submit', run(() => addRelationship(
    $('#relationship-from').value, $('#relationship-to').value, $('#relationship-type').value,
  )));
  $('#relationship-from').addEventListener('change', renderRelationshipForm);
}
