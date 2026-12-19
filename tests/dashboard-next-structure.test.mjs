import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

const srcRoot = path.resolve(import.meta.dirname, '..', 'dashboard-next', 'src');
const readSource = relative => readFile(path.join(srcRoot, relative), 'utf8');

test('Dashboard routes are lazy-loaded under the shared layout', async () => {
  const app = await readSource('App.tsx');
  assert.match(app, /lazy\(\(\) => import\('\.\/pages\/Overview'\)\)/);
  assert.match(app, /lazy\(\(\) => import\('\.\/pages\/Extensions'\)\)/);
  assert.match(app, /<Route path="dashboard" element=\{<Overview \/>\}/);
  assert.match(app, /<Route path="extensions" element=\{<Extensions \/>\}/);
  assert.match(app, /<Suspense fallback=\{<RouteFallback \/>\}>/);
});

test('Dashboard copy and tool metadata remain centralized', async () => {
  const overview = await readSource('pages/Overview.tsx');
  const copy = await readSource('lib/dashboardCopy.ts');
  const tools = await readSource('lib/toolMetadata.ts');
  assert.match(overview, /dashboardLabels/);
  assert.match(copy, /export const dashboardLabels/);
  assert.match(tools, /export const toolIconFiles/);
});

test('Task actions expose accessible menus and protect terminal states', async () => {
  const tasks = await readSource('components/TasksPanel.tsx');
  assert.match(tasks, /aria-haspopup=['"]menu['"]/);
  assert.match(tasks, /role=['"]menuitem['"]/);
  assert.match(tasks, /cancelledTerminal/);
  assert.match(tasks, /status === 'done'/);
});

test('Dashboard panels expose empty states and centralized copy', async () => {
  const overview = await readSource('pages/Overview.tsx');
  const tasks = await readSource('pages/Tasks.tsx');
  assert.match(overview, /EmptyState/);
  assert.match(tasks, /EmptyState/);
  assert.match(overview, /copy\./);
});

test('Dashboard shell keeps responsive layout and design tokens', async () => {
  const css = await readSource('pages/Dashboard.css');
  assert.match(css, /@media\s*\(max-width:/);
  assert.match(css, /\.dashboard-grid/);
  assert.match(css, /\.command-center/);
  assert.match(css, /var\(--(?:accent|color-accent|border|color-line)/);
});

test('Memory supersede and radio reply use dedicated APIs', async () => {
  const memory = await readSource('components/MemoryPanel.tsx');
  const radio = await readSource('components/RadioPanel.tsx');
  assert.match(memory, /memory\/supersede/);
  assert.match(radio, /replyTo/);
  assert.match(radio, /thread/);
});

test('Dashboard color tokens and primitives meet WCAG 2.2 AA contrast targets', async () => {
  const css = await readSource('index.css');
  const button = await readSource('components/ui/button.tsx');
  const chartRow = await readSource('components/ds/ChartRow.tsx');
  const filterBar = await readSource('components/shell/FilterBar.tsx');
  const statusTabs = await readSource('components/shell/StatusTabs.tsx');
  const sectionTabs = await readSource('components/ds/SectionTabs.tsx');
  const layout = await readSource('components/Layout.tsx');

  assert.match(css, /--color-accent-fg:\s*#ffffff;/);
  assert.match(css, /--color-accent-foreground:\s*var\(--color-accent-text\);/);
  assert.match(css, /--color-danger:\s*#d6322f;/);
  assert.match(css, /--color-ink-4:\s*#636b68;/);

  assert.match(button, /active:text-accent-text/);
  assert.doesNotMatch(chartRow, /text-ink-5/);
  assert.doesNotMatch(filterBar, /text-accent-hover/);
  assert.doesNotMatch(statusTabs, /text-accent-hover/);
  assert.doesNotMatch(sectionTabs, /text-accent-hover/);
  assert.doesNotMatch(layout, /text-ink-5/);
});

test('Dashboard shell and pages expose keyboard, ARIA, label, title, and live region semantics', async () => {
  const sectionTabs = await readSource('components/ds/SectionTabs.tsx');
  const layout = await readSource('components/Layout.tsx');
  const toastStack = await readSource('components/ToastStack.tsx');
  const chat = await readSource('pages/Chat.tsx');
  const memory = await readSource('pages/Memory.tsx');
  const roles = await readSource('pages/Roles.tsx');
  const dataPort = await readSource('pages/DataPort.tsx');

  assert.match(sectionTabs, /role="tablist"/);
  assert.match(sectionTabs, /role="tab"/);
  assert.match(sectionTabs, /aria-selected=/);
  assert.match(sectionTabs, /ArrowRight/);
  assert.match(sectionTabs, /ArrowLeft/);

  assert.match(layout, /document\.title\s*=/);
  assert.match(layout, /aria-label=\{text\.breadcrumb\}/);
  assert.match(layout, /aria-label=\{text\.toggleDensity\}/);
  assert.match(layout, /text\.switchToLight/);

  assert.doesNotMatch(toastStack, /className="contents"/);
  assert.match(toastStack, /role="status"/);
  assert.match(toastStack, /role="alert"/);

  assert.match(chat, /role="log"/);
  assert.match(chat, /aria-live="polite"/);
  assert.match(chat, /aria-relevant="additions text"/);

  assert.match(memory, /<button[\s\S]*?type="button"[\s\S]*?setSelected\(record\)/);
  assert.match(roles, /useId\(\)/);
  assert.match(roles, /htmlFor=/);
  assert.match(roles, /aria-describedby=/);
  assert.match(dataPort, /useId\(\)/);
  assert.match(dataPort, /htmlFor=\{fileInputId\}/);
  assert.match(dataPort, /htmlFor=\{bundleInputId\}/);
});

test('TasksCenter splits mount fetch from conditional active-task polling', async () => {
  const tasksCenter = await readSource('pages/TasksCenter.tsx');
  assert.match(tasksCenter, /useEffect\(\(\) => \{\s*void load\(\)\s*\}, \[load\]\)/);
  assert.match(
    tasksCenter,
    /useEffect\(\(\) => \{\s*if \(!hasActive\) return\s*const timer = window\.setInterval\(load, 1500\)\s*return \(\) => window\.clearInterval\(timer\)\s*\}, \[hasActive, load\]\)/
  );
  assert.doesNotMatch(tasksCenter, /useEffect\([\s\S]*?,\s*\[[^\]]*\btasks\b[^\]]*\]\)/);
});
